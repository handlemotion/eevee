/**
 * Shared task progress, artifact, and `agy --output-format stream-json` folding helpers.
 *
 * Mirrors handlemotion/dorks's `ProgressTask` abstraction (`TodoWrite` / `TaskCreate` / `TaskUpdate`)
 * and extends it for Antigravity (`agy`) `update_steps`, `eevee-todo`, and `eevee-artifact`.
 */

import { stripChatMarkdown } from './persona.js';

export type TaskStepStatus = 'pending' | 'in_progress' | 'completed';

export interface TaskStep {
  content: string;
  status: TaskStepStatus;
}

export type TaskArtifactKind = 'doc' | 'table' | 'image' | 'file';

export interface TaskArtifactSummary {
  id: string;
  taskId: string;
  kind: TaskArtifactKind;
  title: string;
  summary: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
  /** The machine's screen as the task left it. The only picture a task's screen may show. */
  screen?: boolean;
  createdAt: number;
}

/** Artifact key the machine's last frame is saved under. */
export const FINAL_SCREEN_KEY = 'final-screen';

/** Where a task's screen comes from: streamed while Eevee's Machine works, frozen on the last frame after. */
export function isTaskScreenLive(status: string): boolean {
  return status === 'queued' || status === 'provisioning' || status === 'running';
}

export function finalScreenOf<T extends { screen?: boolean }>(artifacts: ReadonlyArray<T> | undefined): T | undefined {
  return artifacts?.find((a) => a.screen);
}

export interface ChatFileAttachment {
  id: string;
  title: string;
  mimeType: string;
  sizeBytes?: number;
  taskId: string;
  artifactId: string;
  url?: string;
}

/** Ink on the small page drawn in a document's row. */
export type FilePageTone = 'red' | 'blue' | 'green' | 'orange' | 'neutral';

const DOCUMENT_TYPES: Record<string, { mimes: string[]; tone: FilePageTone }> = {
  pdf: { mimes: ['application/pdf'], tone: 'red' },
  docx: { mimes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'], tone: 'blue' },
  doc: { mimes: ['application/msword'], tone: 'blue' },
  odt: { mimes: ['application/vnd.oasis.opendocument.text'], tone: 'blue' },
  rtf: { mimes: ['application/rtf', 'text/rtf'], tone: 'blue' },
  xlsx: { mimes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], tone: 'green' },
  xls: { mimes: ['application/vnd.ms-excel'], tone: 'green' },
  csv: { mimes: ['text/csv'], tone: 'green' },
  pptx: { mimes: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'], tone: 'orange' },
  ppt: { mimes: ['application/vnd.ms-powerpoint'], tone: 'orange' },
  md: { mimes: ['text/markdown', 'text/x-markdown'], tone: 'neutral' },
  txt: { mimes: ['text/plain'], tone: 'neutral' },
  html: { mimes: ['text/html'], tone: 'neutral' },
  json: { mimes: ['application/json'], tone: 'neutral' },
};

const ARCHIVE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz']);
const ARCHIVE_MIME = /^application\/(x-)?(zip|zip-compressed|rar-compressed|vnd\.rar|7z-compressed|tar|gzip|gtar)$/;

/**
 * The zipped folder drawn in an archive's row, back to front. `fill` names one of `gradients` or is a color.
 * Web and iPhone render these same shapes.
 */
export const ARCHIVE_ART = {
  viewBox: '0 0 42 38',
  width: 36,
  height: 33,
  /** The space a document's page takes, so names line up across rows. */
  slot: { width: 48, height: 42 },
  gradients: {
    back: { from: '#fbbd23', to: '#eea20c' },
    front: { from: '#ffe596', to: '#ffc833' },
  },
  shapes: [
    { d: 'M1 6a4 4 0 0 1 4-4h10.6c1.3 0 2.5.6 3.3 1.6L21.6 7H37a4 4 0 0 1 4 4v21a4 4 0 0 1-4 4H5a4 4 0 0 1-4-4z', fill: 'back' },
    { d: 'M3 10.5A2.5 2.5 0 0 1 5.5 8H25v7H3z', fill: '#ffffff' },
    { d: 'M1 15.2a3.2 3.2 0 0 1 3.2-3.2h13c1.2 0 2.3-.4 3.2-1.2l1.4-1.3a4.6 4.6 0 0 1 3.1-1.2H37a4 4 0 0 1 4 4V32a4 4 0 0 1-4 4H5a4 4 0 0 1-4-4z', fill: 'front' },
    { d: 'M28 9.6h3v1.5h-3zM30 11.8h3v1.5h-3zM28 14h3v1.5h-3zM30 16.2h3v1.5h-3zM28 18.4h3v1.5h-3z', fill: '#c07f0a' },
    { d: 'M29.6 20.8h1.8a1.6 1.6 0 0 1 1.6 1.6v5a2.5 2.5 0 0 1-5 0v-5a1.6 1.6 0 0 1 1.6-1.6z', fill: '#ffffff' },
    { d: 'M30.5 25.6a1.2 1.2 0 1 1 0 2.4 1.2 1.2 0 0 1 0-2.4z', fill: '#c07f0a' },
  ],
} as const;

/** How a file's row in the chat names it. `page` is null for files that are not documents (archives, audio). */
export function describeChatFile(file: Pick<ChatFileAttachment, 'title' | 'mimeType' | 'sizeBytes'>): {
  title: string;
  meta: string;
  page: FilePageTone | null;
  archive: boolean;
} {
  const mime = file.mimeType.split(';')[0]!.trim().toLowerCase();
  const found = /\.([a-z0-9]{1,8})$/i.exec(file.title)?.[1]?.toLowerCase();
  const extension = found === 'markdown' ? 'md' : found === 'htm' ? 'html' : found;
  const type =
    extension && Object.hasOwn(DOCUMENT_TYPES, extension)
      ? extension
      : Object.keys(DOCUMENT_TYPES).find((key) => DOCUMENT_TYPES[key]!.mimes.includes(mime));
  const archive = !type && (extension ? ARCHIVE_EXTENSIONS.has(extension) : ARCHIVE_MIME.test(mime));
  const label = type ?? extension ?? mime.split('/')[1]?.slice(0, 8) ?? 'file';
  return {
    title: found && (archive || type === extension) ? file.title.slice(0, -(found.length + 1)) || file.title : file.title,
    meta: [label.toUpperCase(), formatFileSize(file.sizeBytes)].filter(Boolean).join(' · '),
    page: type ? DOCUMENT_TYPES[type]!.tone : null,
    archive,
  };
}

export function formatFileSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface TaskArtifact extends TaskArtifactSummary {
  content: string;
}

export interface TaskUsage {
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
}

export interface ParsedTaskArtifactInput {
  callKey: string;
  kind: TaskArtifactKind;
  title: string;
  summary: string;
  content: string;
  mimeType?: string;
}

export type TaskPauseKind = 'action' | 'input' | 'user';

export interface TaskUpdateItem {
  id: string;
  taskId: string;
  kind: 'progress' | 'pause' | 'input_request' | 'resumed' | 'completed' | 'failed';
  message: string;
  createdAt: number;
}

export interface ParsedTaskPause {
  message: string;
  kind?: 'action' | 'input';
  checkpoint?: string;
  inputRequestId?: string;
}

export interface ParsedTaskStream {
  isStreamJson: boolean;
  steps: TaskStep[];
  result: string;
  toolsUsed: string[];
  artifacts: ParsedTaskArtifactInput[];
  title?: string;
  durationMs?: number;
  usage?: TaskUsage;
  streamStatus?: string;
  streamError?: string;
  sessionId?: string;
  pauseRequest?: ParsedTaskPause;
  updates?: Array<{ message: string; kind?: string }>;
}

export const TASK_TODO_MARKER = 'EEVEE_TODO_JSON:';
export const TASK_TITLE_MARKER = 'EEVEE_TITLE_JSON:';
export const TASK_ARTIFACT_MARKER = 'EEVEE_ARTIFACT_JSON:';
export const TASK_PAUSE_MARKER = 'EEVEE_PAUSE_JSON:';
export const TASK_UPDATE_MARKER = 'EEVEE_UPDATE_JSON:';

const STEP_STATUSES = new Set<string>(['pending', 'in_progress', 'completed']);
const ARTIFACT_KINDS = new Set<string>(['doc', 'table', 'image', 'file']);

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function normalizeStepStatus(value: unknown, fallback: TaskStepStatus = 'pending'): TaskStepStatus {
  if (typeof value !== 'string') return fallback;
  const lowered = value.trim().toLowerCase();
  if (lowered === 'done') return 'completed';
  if (STEP_STATUSES.has(lowered)) return lowered as TaskStepStatus;
  return fallback;
}

export function normalizeArtifactKind(value: unknown): TaskArtifactKind {
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (lowered === 'pdf') return 'file';
    if (ARTIFACT_KINDS.has(lowered)) {
      return lowered as TaskArtifactKind;
    }
  }
  return 'doc';
}

/**
 * Generates a short plain-text preview for an artifact card (mirroring dorks's `summaryOf`).
 */
export function summaryOfArtifact(content: string, kind: TaskArtifactKind, max = 160): string {
  if (kind === 'image') return 'Image attachment';
  const plain = content
    .replace(/^\s*#{1,6}\s+.*$/m, '')
    .replace(/[#*_`>|]/g, ' ')
    .replace(/-{3,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return kind === 'table' ? 'Table' : kind === 'file' ? 'File' : 'Document';
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/** How the model should name a task. Shared by the chat tool, the voice tool and the fallback namer. */
export const TASK_TITLE_GUIDANCE =
  'Short name for this work, shown to the user: 2 to 6 words in the user\'s language, starting with an -ing verb in English, sentence case, no final period, e.g. "Hiding macOS accessibility indicators" or "Booking Cinemex Manacar tickets". It is a name, not the instruction: never copy the prompt or write "The user wants...".';

const MAX_TASK_NAME_CHARS = 60;

/** Returns a usable model-written task name, or undefined when it is missing or is really the prompt. */
export function cleanTaskTitle(title: unknown, description: string): string | undefined {
  if (typeof title !== 'string') return undefined;
  const clean = title
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .replace(/[.…]+$/, '')
    .trim();
  if (!clean || clean.length > MAX_TASK_NAME_CHARS || /^the user\b/i.test(clean)) return undefined;
  const prompt = description.replace(/\s+/g, ' ').trim().toLowerCase();
  // A long name that only repeats how the prompt starts is a cut-off prompt.
  if (clean.length > 40 && prompt.startsWith(clean.toLowerCase())) return undefined;
  return clean;
}

/**
 * Whether a task has a screen to show: a live stream while Eevee's Machine works, or its last frame after.
 * Work on the user's own computer is not streamed, so its pill opens into the steps alone.
 */
export function taskHasScreen(task: {
  status: string;
  target: 'cloud' | 'computer' | 'boat';
  artifacts?: ReadonlyArray<{ screen?: boolean }>;
}): boolean {
  if (task.target === 'computer') return false;
  return isTaskScreenLive(task.status) || finalScreenOf(task.artifacts) !== undefined;
}

/** What a task is doing, or how it ended, in one plain line: for a preview with no picture or no steps. */
export function taskStatusLine(task: {
  status: string;
  description: string;
  pauseMessage?: string | null;
  updates?: ReadonlyArray<{ message: string }>;
  result?: string | null;
  error?: string | null;
}): string {
  switch (task.status) {
    case 'queued':
    case 'provisioning':
      return 'Getting started…';
    case 'paused':
      return task.pauseMessage?.trim() || 'Waiting for you to continue.';
    case 'running':
      return task.updates?.at(-1)?.message.trim() || 'Working on it…';
    case 'cancelled':
      return 'Stopped.';
    case 'failed':
      return task.error?.trim() || "This didn't work out.";
    default:
      return stripChatMarkdown(task.result ?? '').replace(/\s+/g, ' ').trim() || task.description;
  }
}

/**
 * Derives a compact, scannable title from a raw task prompt when no explicit title is set.
 */
export function deriveTaskTitle(description: string, explicitTitle?: string | null, max = 64): string {
  const cleanExplicit = explicitTitle?.replace(/\s+/g, ' ').trim();
  if (cleanExplicit) {
    return cleanExplicit.length > max ? `${cleanExplicit.slice(0, max - 1).trimEnd()}…` : cleanExplicit;
  }
  const normalized = description.replace(/\s+/g, ' ').trim();
  if (!normalized) return 'Untitled task';

  // Prefer the first sentence when it's reasonably short.
  const firstSentenceMatch = /^(.+?[.!?])(?:\s|$)/.exec(normalized);
  const candidate =
    firstSentenceMatch && firstSentenceMatch[1]!.length >= 16 && firstSentenceMatch[1]!.length <= max
      ? firstSentenceMatch[1]!.replace(/[.!?]+$/, '').trim()
      : normalized;

  if (candidate.length <= max) return candidate;
  const slice = candidate.slice(0, max - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(max * 0.55) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,:;.\-–—\s]+$/, '').trim()}…`;
}

/**
 * Safely parses a stored `steps_json` string into a `TaskStep[]`.
 */
export function parseStoredSteps(raw: string | null | undefined): TaskStep[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: TaskStep[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const content = asString(rec.content) ?? asString(rec.title);
      if (!content) continue;
      out.push({ content, status: normalizeStepStatus(rec.status, 'pending') });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Safely parses a stored `tools_used_json` string into a string array.
 */
export function parseStoredStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  } catch {
    return [];
  }
}

/**
 * Safely parses a stored `usage_json` string into a `TaskUsage`.
 */
export function parseStoredUsage(raw: string | null | undefined): TaskUsage | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    const rec = parsed as Record<string, unknown>;
    const usage: TaskUsage = {};
    if (typeof rec.inputTokens === 'number') usage.inputTokens = rec.inputTokens;
    if (typeof rec.outputTokens === 'number') usage.outputTokens = rec.outputTokens;
    if (typeof rec.thinkingTokens === 'number') usage.thinkingTokens = rec.thinkingTokens;
    if (typeof rec.cacheReadTokens === 'number') usage.cacheReadTokens = rec.cacheReadTokens;
    if (typeof rec.totalTokens === 'number') usage.totalTokens = rec.totalTokens;
    return Object.keys(usage).length > 0 ? usage : undefined;
  } catch {
    return undefined;
  }
}

type TaskFold = { tasks: Map<string, TaskStep>; next: number; family?: 'todo' | 'task' };

function applyTodoList(list: unknown): TaskFold {
  const tasks = new Map<string, TaskStep>();
  if (Array.isArray(list)) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const content = asString(rec.content) ?? asString(rec.title);
      if (!content) continue;
      tasks.set(String(tasks.size + 1), {
        content,
        status: normalizeStepStatus(rec.status, 'pending'),
      });
    }
  }
  return { tasks, next: tasks.size + 1, family: 'todo' };
}

function applyTaskCreate(s: TaskFold, input: Record<string, unknown>, preview?: string): TaskFold {
  const fresh = s.family === 'task';
  const tasks = fresh ? s.tasks : new Map<string, TaskStep>();
  const next = fresh ? s.next : 1;
  const id = /Task #(\S+) created/.exec(preview ?? '')?.[1] ?? String(next);
  const content = asString(input.subject) ?? asString(input.description);
  if (content) tasks.set(id, { content, status: 'pending' });
  return {
    tasks,
    next: /^\d+$/.test(id) ? Math.max(next, Number(id) + 1) : next,
    family: 'task',
  };
}

function applyTaskUpdate(s: TaskFold, input: Record<string, unknown>): TaskFold {
  const id = typeof input.taskId === 'number' ? String(input.taskId) : asString(input.taskId);
  const task = id ? s.tasks.get(id) : undefined;
  if (!id || !task) return s;
  if (input.status === 'deleted') {
    s.tasks.delete(id);
  } else {
    s.tasks.set(id, {
      content: asString(input.subject) ?? task.content,
      status: normalizeStepStatus(input.status, task.status),
    });
  }
  return s;
}

const INTERNAL_HELPER_CMD = /^\s*(?:eevee-todo|eevee-artifact|eevee-task|eevee-input|eevee-pay|eevee-send)\b/;

function friendlyToolLabel(toolName: string, params?: Record<string, unknown>): string | null {
  if (!toolName) return null;
  if (toolName === 'TodoWrite' || toolName === 'TaskCreate' || toolName === 'TaskUpdate' || toolName === 'update_steps') {
    return null;
  }
  if (toolName === 'run_command') {
    const cmd = typeof params?.CommandLine === 'string' ? params.CommandLine : '';
    if (/\beevee-pay\b/.test(cmd)) return 'Payment Approval';
    if (INTERNAL_HELPER_CMD.test(cmd)) return null;
    if (/\beevee-vault\b/.test(cmd)) return 'Vault';
    if (/\beevee-secret\b/.test(cmd)) return 'Secure Inputs';
    if (/\bop\b/.test(cmd)) return '1Password';
    return 'Shell';
  }
  if (toolName === 'call_mcp_tool') {
    const server = asString(params?.ServerName);
    if (server) return server;
    return 'MCP';
  }
  const mcpMatch = /^mcp__([^_]+)__/.exec(toolName);
  if (mcpMatch) return mcpMatch[1]!;
  if (toolName.startsWith('browser_') || toolName === 'open_browser_url' || toolName === 'read_browser_page') {
    return 'Browser';
  }
  if (toolName === 'search_web' || toolName === 'read_url_content') {
    return 'Web';
  }
  if (toolName === 'view_file' || toolName === 'write_to_file' || toolName === 'replace_file_content' || toolName === 'edit_file' || toolName === 'read_file') {
    return 'Files';
  }
  return toolName;
}

function extractMarkersFromText(
  text: string,
  stepIndex: number,
  foldRef: { current: TaskFold },
  artifacts: Map<string, ParsedTaskArtifactInput>,
  setTitle: (t: string) => void,
  setPause: (p: ParsedTaskPause) => void,
  updates: Array<{ message: string; kind?: string }>,
): void {
  if (!text) return;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const todoIdx = line.indexOf(TASK_TODO_MARKER);
    if (todoIdx !== -1) {
      const jsonStr = line.slice(todoIdx + TASK_TODO_MARKER.length).trim();
      try {
        const parsed = JSON.parse(jsonStr);
        foldRef.current = applyTodoList(Array.isArray(parsed) ? parsed : parsed?.steps ?? parsed?.todos);
      } catch {
        // ignore malformed marker
      }
      continue;
    }

    const titleIdx = line.indexOf(TASK_TITLE_MARKER);
    if (titleIdx !== -1) {
      const jsonStr = line.slice(titleIdx + TASK_TITLE_MARKER.length).trim();
      try {
        const parsed = JSON.parse(jsonStr);
        const t = typeof parsed === 'string' ? parsed : asString(parsed?.title);
        if (t) setTitle(t);
      } catch {
        // ignore malformed marker
      }
      continue;
    }

    const pauseIdx = line.indexOf(TASK_PAUSE_MARKER);
    if (pauseIdx !== -1) {
      const jsonStr = line.slice(pauseIdx + TASK_PAUSE_MARKER.length).trim();
      try {
        const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
        const message = asString(parsed.message);
        if (message) {
          const kind = parsed.kind === 'input' ? 'input' : 'action';
          const checkpoint = asString(parsed.checkpoint);
          const inputRequestId = asString(parsed.inputRequestId);
          setPause({
            message,
            kind,
            ...(checkpoint ? { checkpoint } : {}),
            ...(inputRequestId ? { inputRequestId } : {}),
          });
        }
      } catch {
        // ignore malformed marker
      }
      continue;
    }

    const updateIdx = line.indexOf(TASK_UPDATE_MARKER);
    if (updateIdx !== -1) {
      const jsonStr = line.slice(updateIdx + TASK_UPDATE_MARKER.length).trim();
      try {
        const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
        const message = asString(parsed.message);
        if (message) {
          const kind = asString(parsed.kind);
          updates.push({ message, ...(kind ? { kind } : {}) });
        }
      } catch {
        // ignore malformed marker
      }
      continue;
    }

    const artIdx = line.indexOf(TASK_ARTIFACT_MARKER);
    if (artIdx !== -1) {
      const jsonStr = line.slice(artIdx + TASK_ARTIFACT_MARKER.length).trim();
      try {
        const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
        const title = asString(parsed.title);
        const content = typeof parsed.content === 'string' ? parsed.content : '';
        if (!title || !content) continue;
        const kind = normalizeArtifactKind(parsed.kind);
        const callKey = asString(parsed.id) ?? asString(parsed.callKey) ?? `step-${stepIndex}-${i}`;
        const summary = asString(parsed.summary) ?? summaryOfArtifact(content, kind);
        const mimeType = asString(parsed.mimeType);
        artifacts.set(callKey, {
          callKey,
          kind,
          title,
          summary,
          content,
          ...(mimeType ? { mimeType } : {}),
        });
      } catch {
        // ignore malformed marker
      }
    }
  }
}

/**
 * Parses `agy -p --output-format stream-json` NDJSON stdout into structured task state:
 * folded steps, clean Markdown result, deduplicated tools used, artifacts, duration, and usage.
 * Falls back cleanly to plain-text `result` when `stdout` is not stream-json.
 */
export function parseTaskStream(stdout: string): ParsedTaskStream {
  const empty: ParsedTaskStream = {
    isStreamJson: false,
    steps: [],
    result: stdout,
    toolsUsed: [],
    artifacts: [],
  };
  if (!stdout || !stdout.trim()) return empty;

  const lines = stdout.split(/\r?\n/);
  let parsedJsonEvents = 0;
  const foldRef: { current: TaskFold } = { current: { tasks: new Map(), next: 1 } };
  const toolsUsedSet = new Set<string>();
  const artifactsMap = new Map<string, ParsedTaskArtifactInput>();

  let latestTitle: string | undefined;
  let latestPause: ParsedTaskPause | undefined;
  let latestSessionId: string | undefined;
  const updates: Array<{ message: string; kind?: string }> = [];
  let lastResponseStepIndex = -1;
  let streamingResponse = '';
  let finalResponse: string | undefined;
  let durationMs: number | undefined;
  let usage: TaskUsage | undefined;
  let streamStatus: string | undefined;
  let streamError: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const eventType = typeof obj.event === 'string' ? obj.event : undefined;
    const codexType = typeof obj.type === 'string' ? obj.type : undefined;
    if (!eventType && !codexType) continue;

    if (!eventType && codexType) {
      // Claude Code CLI (`claude -p --output-format stream-json --verbose`) JSONL event format
      if (codexType === 'system' || codexType === 'assistant' || codexType === 'user' || codexType === 'result') {
        parsedJsonEvents++;
        const claudeSid = asString(obj.session_id);
        if (claudeSid) latestSessionId = claudeSid;
        if (codexType === 'assistant' && obj.message && typeof obj.message === 'object') {
          const msg = obj.message as Record<string, unknown>;
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          let msgText = '';
          for (const rawBlock of blocks) {
            if (!rawBlock || typeof rawBlock !== 'object') continue;
            const block = rawBlock as Record<string, unknown>;
            if (block.type === 'text' && typeof block.text === 'string') {
              msgText += block.text;
            } else if (block.type === 'tool_use') {
              const name = typeof block.name === 'string' ? block.name : '';
              const input =
                block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : undefined;
              const label =
                name === 'Bash'
                  ? (() => {
                      const cmd = typeof input?.command === 'string' ? input.command : '';
                      if (/\beevee-pay\b/.test(cmd)) return 'Payment Approval';
                      if (INTERNAL_HELPER_CMD.test(cmd)) return null;
                      if (/\beevee-vault\b/.test(cmd)) return 'Vault';
                      if (/\beevee-secret\b/.test(cmd)) return 'Secure Inputs';
                      if (/\bop\b/.test(cmd)) return '1Password';
                      return 'Shell';
                    })()
                  : friendlyToolLabel(name, input);
              if (label) toolsUsedSet.add(label);
              if (name === 'TodoWrite' && input) {
                foldRef.current = applyTodoList(input.todos);
              } else if (name === 'TaskCreate' && input) {
                foldRef.current = applyTaskCreate(foldRef.current, input);
              } else if (name === 'TaskUpdate' && input) {
                foldRef.current = applyTaskUpdate(foldRef.current, input);
              }
            }
          }
          if (msgText.trim()) streamingResponse = msgText;
        } else if (codexType === 'user' && obj.message && typeof obj.message === 'object') {
          const msg = obj.message as Record<string, unknown>;
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          for (const rawBlock of blocks) {
            if (!rawBlock || typeof rawBlock !== 'object') continue;
            const block = rawBlock as Record<string, unknown>;
            if (block.type === 'tool_result') {
              const contentStr =
                typeof block.content === 'string'
                  ? block.content
                  : Array.isArray(block.content)
                    ? block.content
                        .map((c) => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string' ? (c as Record<string, unknown>).text : ''))
                        .join('\n')
                    : '';
              if (contentStr) {
                extractMarkersFromText(
                  contentStr,
                  parsedJsonEvents,
                  foldRef,
                  artifactsMap,
                  (t) => {
                    latestTitle = t;
                  },
                  (p) => {
                    latestPause = p;
                  },
                  updates,
                );
              }
            }
          }
        } else if (codexType === 'result') {
          if (typeof obj.result === 'string' && obj.result.trim()) {
            finalResponse = obj.result;
          }
          if (typeof obj.duration_ms === 'number' && Number.isFinite(obj.duration_ms)) {
            durationMs = Math.round(obj.duration_ms);
          }
          if (obj.is_error === true || obj.subtype === 'error_during_execution') {
            streamStatus = 'ERROR';
            if (typeof obj.result === 'string' && obj.result.trim()) streamError = obj.result.trim();
          } else {
            streamStatus = 'SUCCESS';
          }
          if (obj.usage && typeof obj.usage === 'object') {
            const u = obj.usage as Record<string, unknown>;
            const nextUsage: TaskUsage = {};
            if (typeof u.input_tokens === 'number') nextUsage.inputTokens = u.input_tokens;
            if (typeof u.output_tokens === 'number') nextUsage.outputTokens = u.output_tokens;
            if (typeof u.cache_read_input_tokens === 'number') nextUsage.cacheReadTokens = u.cache_read_input_tokens;
            if (nextUsage.inputTokens !== undefined || nextUsage.outputTokens !== undefined) {
              nextUsage.totalTokens = (nextUsage.inputTokens ?? 0) + (nextUsage.outputTokens ?? 0);
            }
            if (Object.keys(nextUsage).length > 0) usage = nextUsage;
          }
        }
        continue;
      }

      // OpenAI Codex CLI (`codex exec --json`) JSONL event format
      if (
        codexType === 'thread.started' ||
        codexType === 'turn.started' ||
        codexType === 'item.started' ||
        codexType === 'item.updated' ||
        codexType === 'item.completed' ||
        codexType === 'turn.completed' ||
        codexType === 'turn.failed' ||
        codexType === 'error'
      ) {
        parsedJsonEvents++;
      } else {
        continue;
      }

      if (codexType === 'thread.started') {
        const tid = asString(obj.thread_id);
        if (tid) latestSessionId = tid;
      } else if ((codexType === 'item.completed' || codexType === 'item.updated') && obj.item && typeof obj.item === 'object') {
        const item = obj.item as Record<string, unknown>;
        const itemType = typeof item.type === 'string' ? item.type : '';
        if (itemType === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
          streamingResponse = item.text;
          if (codexType === 'item.completed') finalResponse = item.text;
        } else if (itemType === 'command_execution') {
          const cmd = typeof item.command === 'string' ? item.command : '';
          if (cmd && !INTERNAL_HELPER_CMD.test(cmd)) {
            if (/\beevee-vault\b/.test(cmd)) toolsUsedSet.add('Vault');
            else if (/\beevee-secret\b/.test(cmd)) toolsUsedSet.add('Secure Inputs');
            else if (/\bop\b/.test(cmd)) toolsUsedSet.add('1Password');
            else toolsUsedSet.add('Shell');
          }
          const out = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
          if (out) {
            extractMarkersFromText(
              out,
              parsedJsonEvents,
              foldRef,
              artifactsMap,
              (t) => {
                latestTitle = t;
              },
              (p) => {
                latestPause = p;
              },
              updates,
            );
          }
        } else if (itemType === 'mcp_tool_call') {
          const server = asString(item.server) ?? asString(item.tool) ?? 'MCP';
          toolsUsedSet.add(server);
        } else if (itemType === 'file_change') {
          toolsUsedSet.add('Files');
        } else if (itemType === 'web_search') {
          toolsUsedSet.add('Web');
        } else if (itemType === 'todo_list' && Array.isArray(item.items)) {
          foldRef.current = applyTodoList(
            item.items.map((it) => {
              const rec = it && typeof it === 'object' ? (it as Record<string, unknown>) : {};
              return {
                content: rec.text ?? rec.content ?? rec.title,
                status: rec.completed === true ? 'completed' : rec.status ?? 'pending',
              };
            }),
          );
        }
      } else if (codexType === 'turn.completed') {
        streamStatus = 'SUCCESS';
        if (obj.usage && typeof obj.usage === 'object') {
          const u = obj.usage as Record<string, unknown>;
          const nextUsage: TaskUsage = {};
          if (typeof u.input_tokens === 'number') nextUsage.inputTokens = u.input_tokens;
          if (typeof u.output_tokens === 'number') nextUsage.outputTokens = u.output_tokens;
          if (typeof u.cached_input_tokens === 'number') nextUsage.cacheReadTokens = u.cached_input_tokens;
          if (nextUsage.inputTokens !== undefined || nextUsage.outputTokens !== undefined) {
            nextUsage.totalTokens = (nextUsage.inputTokens ?? 0) + (nextUsage.outputTokens ?? 0);
          }
          if (Object.keys(nextUsage).length > 0) usage = nextUsage;
        }
      } else if (codexType === 'turn.failed' || codexType === 'error') {
        streamStatus = 'ERROR';
        const errObj = obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : undefined;
        const msg =
          (typeof errObj?.message === 'string' && errObj.message.trim()) ||
          (typeof obj.message === 'string' && obj.message.trim()) ||
          undefined;
        if (msg) streamError = msg;
      }
      continue;
    }

    parsedJsonEvents++;

    if (eventType === 'init') {
      const cid = asString(obj.conversation_id);
      if (cid) latestSessionId = cid;
    } else if (eventType === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
      const su = obj.step_update as Record<string, unknown>;
      const stepIndex = typeof su.step_index === 'number' ? su.step_index : 0;
      const stepType = typeof su.step_type === 'string' ? su.step_type : '';
      const state = typeof su.state === 'string' ? su.state : '';

      if (stepType === 'agent_response') {
        const delta = typeof su.text_delta === 'string' ? su.text_delta : '';
        if (delta) {
          if (stepIndex !== lastResponseStepIndex) {
            lastResponseStepIndex = stepIndex;
            streamingResponse = delta;
          } else {
            streamingResponse += delta;
          }
        }
      } else if (stepType === 'tool') {
        const toolInfo =
          su.tool_info && typeof su.tool_info === 'object' ? (su.tool_info as Record<string, unknown>) : undefined;
        const toolName =
          (typeof su.tool_name === 'string' && su.tool_name) ||
          (typeof toolInfo?.name === 'string' && toolInfo.name) ||
          '';
        const params =
          toolInfo?.parameters && typeof toolInfo.parameters === 'object'
            ? (toolInfo.parameters as Record<string, unknown>)
            : undefined;
        const output = typeof toolInfo?.output === 'string' ? toolInfo.output : '';

        const label = friendlyToolLabel(toolName, params);
        if (label) toolsUsedSet.add(label);

        if (state !== 'ERROR') {
          if (toolName === 'TodoWrite' && params) {
            foldRef.current = applyTodoList(params.todos);
          } else if (toolName === 'update_steps' && params) {
            foldRef.current = applyTodoList(params.steps);
          } else if (toolName === 'TaskCreate' && params) {
            foldRef.current = applyTaskCreate(foldRef.current, params, output);
          } else if (toolName === 'TaskUpdate' && params) {
            foldRef.current = applyTaskUpdate(foldRef.current, params);
          }
        }

        if (output) {
          extractMarkersFromText(
            output,
            stepIndex,
            foldRef,
            artifactsMap,
            (t) => {
              latestTitle = t;
            },
            (p) => {
              latestPause = p;
            },
            updates,
          );
        }
      }
    } else if (eventType === 'result' && obj.result && typeof obj.result === 'object') {
      const res = obj.result as Record<string, unknown>;
      if (typeof res.response === 'string') {
        finalResponse = res.response;
      }
      if (typeof res.status === 'string') {
        streamStatus = res.status;
      }
      if (typeof res.error === 'string' && res.error.trim()) {
        streamError = res.error.trim();
      }
      if (typeof res.duration_seconds === 'number' && Number.isFinite(res.duration_seconds)) {
        durationMs = Math.round(res.duration_seconds * 1000);
      }
      if (res.usage && typeof res.usage === 'object') {
        const u = res.usage as Record<string, unknown>;
        const nextUsage: TaskUsage = {};
        if (typeof u.input_tokens === 'number') nextUsage.inputTokens = u.input_tokens;
        if (typeof u.output_tokens === 'number') nextUsage.outputTokens = u.output_tokens;
        if (typeof u.thinking_tokens === 'number') nextUsage.thinkingTokens = u.thinking_tokens;
        if (typeof u.cache_read_tokens === 'number') nextUsage.cacheReadTokens = u.cache_read_tokens;
        if (typeof u.total_tokens === 'number') nextUsage.totalTokens = u.total_tokens;
        if (Object.keys(nextUsage).length > 0) usage = nextUsage;
      }
    }
  }

  if (parsedJsonEvents === 0) {
    return empty;
  }

  const result = (finalResponse ?? streamingResponse).trim();
  return {
    isStreamJson: true,
    steps: Array.from(foldRef.current.tasks.values()),
    result,
    toolsUsed: Array.from(toolsUsedSet),
    artifacts: Array.from(artifactsMap.values()),
    ...(latestTitle ? { title: latestTitle } : {}),
    ...(latestSessionId ? { sessionId: latestSessionId } : {}),
    ...(latestPause ? { pauseRequest: latestPause } : {}),
    ...(updates.length > 0 ? { updates } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(usage ? { usage } : {}),
    ...(streamStatus ? { streamStatus } : {}),
    ...(streamError ? { streamError } : {}),
  };
}
