/**
 * Direct edge Gemini chat loop for Eevee (Web, Desktop, and Proactive checks).
 *
 * Runs turns in seconds directly on Cloudflare Workers with zero VM wake:
 * - Parallel multi-round tool-calling against Cloud MCP servers, MemoryEngine,
 *   web search (isolated sub-call), ConfirmationGate, and silent TaskCoordinator
 *   delegation for genuinely heavy background work
 * - Filters `thought: true` reasoning parts while preserving `modelParts`
 *   verbatim (including `thoughtSignature`) across tool-call rounds
 * - Streams plain-text deltas over SSE when `onTextDelta` is supplied
 */

import { EEVEE_CHARACTER, EEVEE_TEXTING_RULES, LIVE_INTERACTIONS_API_BASE, type UserLocation } from '@eevee/shared';
import {
  CACHE_CONTROL_OFF,
  DEFAULT_EDGE_CHAT_MODEL,
  DEFAULT_EDGE_THINKING_LEVEL,
  FALLBACK_EDGE_CHAT_MODEL,
  isGemini4Model,
  standardAgentModel,
  LIGHT_UTILITY_MODEL,
  isNoReplySentinel,
} from './constants.js';
import {
  addLlmUsage,
  emptyLlmUsage,
  extractGeminiUsage,
  logLlmUsage,
  type LlmUsageMetrics,
} from '../telemetry/llm-usage.js';
import { callAnthropicRound, isAnthropicEdgeModel, withoutAnthropicParts } from '../anthropic/edge-adapter.js';
import { callOpenAiRound, isOpenAiEdgeModel, withoutOpenAiParts } from '../openai/edge-adapter.js';
import {
  GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT,
  getGoogleGroundingMonthlyUsage,
  isFreshOrLiveSearchQuery,
  recordGoogleGroundingUsage,
  runExaLiteSearch,
} from './search-quota.js';

/** What a retry falls back to when the full prompt was refused: still Eevee, with none of the tool rules. */
const MINIMAL_CHAT_INSTRUCTION = `You are Eevee, texting the user 1-on-1. ${EEVEE_CHARACTER} ${EEVEE_TEXTING_RULES} Plain text only.`;

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export interface ConversationAttachment {
  mimeType: string;
  dataBase64: string;
}

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface GeminiContentPart {
  text?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    name?: string;
    args?: Record<string, unknown>;
    id?: string;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
    id?: string;
  };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiContentPart[];
}

export interface ResolvedEdgeModel {
  model: string;
  thinkingLevel?: ThinkingLevel;
}

export interface EdgeChatTurnInput {
  apiKey: string;
  /** Needed to run `gpt-` models. Without it they fall back to `fallbackModel`. */
  openaiApiKey?: string;
  /** Needed to run `claude-` models. Without it they fall back to `fallbackModel`. */
  anthropicApiKey?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  fallbackModel?: string;
  systemInstruction: string;
  /** Optional per-user semi-static system block cached at a shorter TTL (30m OpenAI / 5m Anthropic) than global static rules. */
  semiStaticSystemInstruction?: string;
  contents: GeminiContent[];
  functionDeclarations: GeminiFunctionDeclaration[];
  executeTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  maxRounds?: number;
  timeoutMs?: number;
  toolTimeoutMs?: number;
  /** Optional per-tool timeout overrides in milliseconds (e.g. task start/resume). */
  toolTimeouts?: Record<string, number>;
  /** Optional override for the payload returned to the model when a tool call times out. */
  onToolTimeout?: (name: string, timeoutMs: number) => Record<string, unknown>;
  maxToolResultChars?: number;
  onBeforeRound?: () => Promise<void> | void;
  /**
   * Once tools have run, stop starting or waiting on rounds after this many ms and answer from what
   * was found, so a slow search ends in an answer instead of a timeout.
   */
  answerByMs?: number;
  /** When set and a round asks for a tool it refuses, the turn stops before running that round's tools. */
  canRunTool?: (name: string) => boolean;
  /** Optional routing/isolation key for OpenAI prompt caching (e.g. `user:<id>:chat`). */
  promptCacheKey?: string;
  /** Optional OpenAI prompt cache TTL (`'30m'` default or `'12h'` for shared/sporadic chat prefixes). */
  promptCacheTtl?: '30m' | '12h';
  /** Opts out of cache writes (Gemini 4 `cacheControl: OFF`, OpenAI explicit mode with no breakpoints). */
  cacheControlOff?: boolean;
  /** Optional incremental plain-text delta callback for real-time SSE streaming. */
  onTextDelta?: (delta: string) => void;
  /** Called when the loop pauses typing to run background tools (false) or starts composing the final reply (true). */
  onTypingChange?: (typing: boolean) => void;
  fetchImpl?: typeof fetch;
}

export interface EdgeChatTurnResult {
  ok: boolean;
  reply: string;
  suppressed: boolean;
  roundsUsed: number;
  toolCallsUsed: number;
  modelUsed: string;
  usage?: LlmUsageMetrics;
  error?: string;
}

const MODEL_FALLBACK_STATUSES: ReadonlySet<number> = new Set([400, 404, 429, 500, 502, 503, 504]);
const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_TOOL_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_TOOL_RESULT_CHARS = 12_000;
const WEB_SEARCH_TIMEOUT_MS = 10_000;
const WEB_SEARCH_CACHE_TTL_MS = 10 * 60_000;
const WEB_SEARCH_CACHE_TTL_SECONDS = Math.round(WEB_SEARCH_CACHE_TTL_MS / 1000);
const MAX_WEB_SEARCH_CACHE_ENTRIES = 128;

interface CachedWebSearchEntry {
  result: Record<string, unknown>;
  expiresAt: number;
}

const webSearchCache = new Map<string, CachedWebSearchEntry>();

/** Clears the in-isolate edge web search cache (primarily for deterministic tests). */
export function clearEdgeWebSearchCache(): void {
  webSearchCache.clear();
}

function edgeCacheBucket(): Cache | null {
  try {
    const storage = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
    return storage?.default ?? null;
  } catch {
    return null;
  }
}

function edgeSearchCacheRequest(cacheKey: string, today: string): Request {
  return new Request(
    `https://eevee-search-cache.internal/v1?d=${encodeURIComponent(today)}&q=${encodeURIComponent(cacheKey)}`,
  );
}

const ALLOWED_REST_SCHEMA_KEYS = new Set([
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
  'nullable',
  'anyOf',
]);

export function supportsThinkingLevel(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.includes('helium') || lower.includes('gemini-3');
}

/**
 * Resolves a model setting (which may carry an effort suffix like
 * `gemini-helium-low`) into a Gemini REST API model id and optional `thinkingLevel`.
 */
export function resolveEdgeGeminiModel(
  channelModel?: string | null,
  envDefaultModel?: string | null,
): ResolvedEdgeModel {
  const raw = (channelModel?.trim() || envDefaultModel?.trim() || DEFAULT_EDGE_CHAT_MODEL).trim();
  const lower = raw.toLowerCase();

  const effortMatch = /^([a-z0-9._-]+)-(minimal|low|medium|high)$/.exec(lower);
  if (effortMatch) {
    const base = effortMatch[1]!;
    const effort = effortMatch[2] as ThinkingLevel;
    if (base === 'gemini-helium' || base.startsWith('gemini-3')) {
      return { model: base, thinkingLevel: effort };
    }
  }

  if (lower === 'gemini-helium' || lower.startsWith('gemini-3')) {
    return { model: lower, thinkingLevel: DEFAULT_EDGE_THINKING_LEVEL };
  }

  if (
    lower === 'gemini-2.5-flash' ||
    lower === 'gemini-2.5-pro' ||
    lower === 'gemini-2.5-flash-lite'
  ) {
    return { model: lower };
  }

  return { model: DEFAULT_EDGE_CHAT_MODEL, thinkingLevel: DEFAULT_EDGE_THINKING_LEVEL };
}

function sanitizeSchemaNode(node: unknown): Record<string, unknown> {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    return { type: 'object', properties: {} };
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(src)) {
    if (key === 'oneOf' && Array.isArray(value)) {
      const converted = value.map((item) => sanitizeSchemaNode(item));
      if (converted.length > 0) out.anyOf = converted;
      continue;
    }
    if (!ALLOWED_REST_SCHEMA_KEYS.has(key)) continue;

    if (key === 'properties' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
        cleanProps[propKey] = sanitizeSchemaNode(propVal);
      }
      out.properties = cleanProps;
    } else if (key === 'items') {
      out.items = sanitizeSchemaNode(value);
    } else if (key === 'anyOf' && Array.isArray(value)) {
      out.anyOf = value.map((item) => sanitizeSchemaNode(item));
    } else if (key === 'enum' && Array.isArray(value)) {
      const stringEnum = value.filter((item): item is string => typeof item === 'string');
      if (stringEnum.length > 0) {
        out.enum = stringEnum;
        if (!out.type) out.type = 'string';
      }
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

  if (out.type === 'array' && !out.items) {
    out.items = { type: 'string' };
  }

  if (Array.isArray(out.required)) {
    const props =
      typeof out.properties === 'object' && out.properties !== null && !Array.isArray(out.properties)
        ? (out.properties as Record<string, unknown>)
        : {};
    const validRequired = (out.required as string[]).filter((k) => k in props);
    if (validRequired.length > 0) {
      out.required = validRequired;
    } else {
      delete out.required;
    }
  }

  return out;
}

/** Converts an MCP/Live JSON Schema into a Gemini v1beta REST Schema safe for `functionDeclarations`. */
export function toGeminiRestSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const clean = sanitizeSchemaNode(schema ?? { type: 'object', properties: {} });
  if (clean.type !== 'object') {
    clean.type = 'object';
  }
  if (typeof clean.properties !== 'object' || clean.properties === null || Array.isArray(clean.properties)) {
    clean.properties = {};
  }
  if (Array.isArray(clean.required)) {
    const props = clean.properties as Record<string, unknown>;
    const validRequired = (clean.required as string[]).filter((k) => k in props);
    if (validRequired.length > 0) {
      clean.required = validRequired;
    } else {
      delete clean.required;
    }
  }
  return clean;
}

function wrapToolResponse(result: unknown): Record<string, unknown> {
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  return { result };
}

const TOOL_TRUNCATION_NOTE =
  'Tool output truncated for latency; request a narrower query if you need more detail.';

/**
 * Caps oversized tool payloads so a single verbose MCP response cannot blow up
 * token latency or context budgets while preserving key top-level status fields.
 */
export function truncateToolResult(
  result: Record<string, unknown>,
  maxChars: number = DEFAULT_MAX_TOOL_RESULT_CHARS,
): Record<string, unknown> {
  const limit = Math.max(1, Math.floor(maxChars));
  let serialized: string;
  try {
    serialized = JSON.stringify(result);
  } catch {
    return {
      truncated: true,
      originalChars: -1,
      preview: String(result).slice(0, Math.max(0, limit - 200)),
      note: TOOL_TRUNCATION_NOTE,
    };
  }

  if (serialized.length <= limit) {
    return result;
  }

  const preserved: Record<string, unknown> = {};
  for (const key of ['ok', 'status', 'id', 'error'] as const) {
    const value = result[key];
    if (
      typeof value === 'boolean' ||
      typeof value === 'number' ||
      (typeof value === 'string' && value.length <= 160)
    ) {
      preserved[key] = value;
    }
  }

  const basePayload: Record<string, unknown> = {
    ...preserved,
    truncated: true,
    originalChars: serialized.length,
    preview: '',
    note: TOOL_TRUNCATION_NOTE,
  };

  const overhead = JSON.stringify(basePayload).length;
  const previewBudget = Math.max(0, limit - overhead);
  let preview = serialized.slice(0, previewBudget);

  while (preview.length > 0) {
    basePayload.preview = preview;
    const encodedLen = JSON.stringify(basePayload).length;
    if (encodedLen <= limit) break;
    const excess = encodedLen - limit;
    preview = preview.slice(0, Math.max(0, preview.length - excess));
  }
  basePayload.preview = preview;

  return basePayload;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        sorted[key] = canonicalizeValue(val);
      }
    }
    return sorted;
  }
  return value;
}

function makeToolCallKey(name: string, args: Record<string, unknown>): string {
  try {
    return `${name}:${JSON.stringify(canonicalizeValue(args))}`;
  } catch {
    return `${name}:${String(args)}`;
  }
}

async function executeToolWithTimeout(
  executeTool: EdgeChatTurnInput['executeTool'],
  name: string,
  args: Record<string, unknown>,
  toolTimeoutMs: number,
  onToolTimeout?: EdgeChatTurnInput['onToolTimeout'],
): Promise<Record<string, unknown>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const toolPromise = Promise.resolve()
      .then(() => executeTool(name, args))
      .then((res) => wrapToolResponse(res))
      .catch((err): Record<string, unknown> => ({
        error: err instanceof Error ? err.message : String(err),
      }));

    const timeoutPromise = new Promise<Record<string, unknown>>((resolve) => {
      timer = setTimeout(() => {
        resolve(
          onToolTimeout
            ? onToolTimeout(name, toolTimeoutMs)
            : {
                error: `Tool "${name}" timed out after ${toolTimeoutMs}ms. Try another approach or answer with what you have.`,
              },
        );
      }, toolTimeoutMs);
    });

    return await Promise.race([toolPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function stripInlineDataFromContents(
  contents: GeminiContent[],
  keepLastTurnMedia: boolean,
): GeminiContent[] {
  const out: GeminiContent[] = [];
  for (let i = 0; i < contents.length; i += 1) {
    const turn = contents[i]!;
    const isLast = i === contents.length - 1;
    const parts =
      keepLastTurnMedia && isLast
        ? [...turn.parts]
        : turn.parts.filter((p) => !p.inlineData);
    if (parts.length > 0) {
      out.push({ role: turn.role, parts });
    }
  }
  while (out.length > 0 && out[0]!.role !== 'user') {
    out.shift();
  }
  return out;
}

function buildBlockRecoveryStages(
  contents: GeminiContent[],
  systemInstruction: string,
): Array<{ stage: string; contents: GeminiContent[]; systemInstruction: string; dropTools: boolean }> {
  const stages: Array<{ stage: string; contents: GeminiContent[]; systemInstruction: string; dropTools: boolean }> = [];
  const hasEarlierMedia = contents.slice(0, -1).some((c) => c.parts.some((p) => Boolean(p.inlineData)));
  const hasAnyMedia = contents.some((c) => c.parts.some((p) => Boolean(p.inlineData)));

  if (hasEarlierMedia) {
    const stripped = stripInlineDataFromContents(contents, true);
    if (stripped.length > 0) {
      stages.push({ stage: 'strip_old_images', contents: stripped, systemInstruction, dropTools: false });
    }
  }

  const textOnlyAll = hasAnyMedia ? stripInlineDataFromContents(contents, false) : contents;
  if (textOnlyAll.length > 6) {
    const recent = textOnlyAll.slice(-6);
    while (recent.length > 0 && recent[0]!.role !== 'user') recent.shift();
    if (recent.length > 0) {
      stages.push({ stage: 'recent_6_text_only', contents: recent, systemInstruction, dropTools: false });
    }
  } else if (hasAnyMedia && textOnlyAll.length > 0) {
    stages.push({ stage: 'all_text_only', contents: textOnlyAll, systemInstruction, dropTools: false });
  }

  const lastUser = [...textOnlyAll].reverse().find((c) => c.role === 'user');
  if (lastUser) {
    stages.push({ stage: 'latest_turn_only', contents: [lastUser], systemInstruction, dropTools: false });
    stages.push({
      stage: 'minimal_system_latest_turn',
      contents: [lastUser],
      systemInstruction:
        MINIMAL_CHAT_INSTRUCTION,
      dropTools: true,
    });
  }

  return stages;
}

function extractVisibleText(parts: GeminiContentPart[]): string {
  return parts
    .filter((p) => p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('')
    .trim();
}

interface GenerateContentResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiContentPart[];
    };
    groundingMetadata?: {
      webSearchQueries?: string[];
      groundingChunks?: Array<{
        web?: {
          uri?: string;
          title?: string;
        };
      }>;
    };
    finishReason?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    cacheWriteTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { message?: string; status?: string; code?: number };
}

function invokeFetch(
  fetchImpl: typeof fetch | undefined,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return fetchImpl && fetchImpl !== globalThis.fetch
    ? fetchImpl(input, init)
    : globalThis.fetch(input, init);
}

async function callGenerateContent(opts: {
  fetchImpl?: typeof fetch;
  apiKey: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  systemInstruction: string;
  /** Optional per-user semi-static system block cached at a shorter TTL (30m OpenAI / 5m Anthropic) than global static rules. */
  semiStaticSystemInstruction?: string;
  contents: GeminiContent[];
  tools?: Array<Record<string, unknown>>;
  temperature?: number;
  maxOutputTokens?: number;
  cacheControl?: { mode: 'OFF' };
  promptCacheKey?: string;
  promptCacheTtl?: '30m' | '12h';
  cacheControlOff?: boolean;
  signal: AbortSignal;
}): Promise<{ ok: true; data: GenerateContentResponse } | { ok: false; status: number; message: string }> {
  if (isOpenAiEdgeModel(opts.model)) {
    return callOpenAiRound({
      ...opts,
      contents: withoutAnthropicParts(opts.contents),
      ...(opts.cacheControl ? { cacheControlOff: true } : {}),
    });
  }
  if (isAnthropicEdgeModel(opts.model)) {
    return callAnthropicRound({
      ...opts,
      contents: withoutOpenAiParts(opts.contents),
      ...(opts.cacheControl ? { cacheControlOff: true } : {}),
    });
  }
  const generationConfig: Record<string, unknown> = {};
  if (opts.temperature !== undefined) generationConfig.temperature = opts.temperature;
  if (opts.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = opts.maxOutputTokens;
  if (opts.thinkingLevel && supportsThinkingLevel(opts.model)) {
    generationConfig.thinkingConfig = { thinkingLevel: opts.thinkingLevel };
  }

  const effectiveCacheControl =
    opts.cacheControl ?? (opts.cacheControlOff && isGemini4Model(opts.model) ? CACHE_CONTROL_OFF : undefined);

  const combinedSystem = opts.semiStaticSystemInstruction?.trim()
    ? `${opts.systemInstruction}\n\n${opts.semiStaticSystemInstruction.trim()}`
    : opts.systemInstruction;

  const body: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: combinedSystem }],
    },
    contents: withoutAnthropicParts(withoutOpenAiParts(opts.contents)),
    ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    ...(effectiveCacheControl ? { cacheControl: effectiveCacheControl } : {}),
  };

  const res = await invokeFetch(
    opts.fetchImpl,
    `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(opts.model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': opts.apiKey,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    },
  );

  const rawText = await res.text().catch(() => '');
  let parsed: GenerateContentResponse = {};
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText) as GenerateContentResponse;
    } catch {
      parsed = {};
    }
  }

  if (!res.ok) {
    const errMsg = parsed.error?.message || rawText.slice(0, 260) || `HTTP ${res.status}`;
    return { ok: false, status: res.status, message: errMsg };
  }

  return { ok: true, data: parsed };
}

async function callGenerateContentStream(opts: {
  fetchImpl?: typeof fetch;
  apiKey: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  systemInstruction: string;
  /** Optional per-user semi-static system block cached at a shorter TTL (30m OpenAI / 5m Anthropic) than global static rules. */
  semiStaticSystemInstruction?: string;
  contents: GeminiContent[];
  tools?: Array<Record<string, unknown>>;
  temperature?: number;
  maxOutputTokens?: number;
  promptCacheKey?: string;
  promptCacheTtl?: '30m' | '12h';
  cacheControlOff?: boolean;
  onTextDelta: (delta: string) => void;
  signal: AbortSignal;
}): Promise<{ ok: true; data: GenerateContentResponse } | { ok: false; status: number; message: string }> {
  if (isOpenAiEdgeModel(opts.model)) {
    return callOpenAiRound({ ...opts, contents: withoutAnthropicParts(opts.contents) });
  }
  if (isAnthropicEdgeModel(opts.model)) {
    return callAnthropicRound({ ...opts, contents: withoutOpenAiParts(opts.contents) });
  }
  const generationConfig: Record<string, unknown> = {};
  if (opts.temperature !== undefined) generationConfig.temperature = opts.temperature;
  if (opts.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = opts.maxOutputTokens;
  if (opts.thinkingLevel && supportsThinkingLevel(opts.model)) {
    generationConfig.thinkingConfig = { thinkingLevel: opts.thinkingLevel };
  }

  const combinedSystem = opts.semiStaticSystemInstruction?.trim()
    ? `${opts.systemInstruction}\n\n${opts.semiStaticSystemInstruction.trim()}`
    : opts.systemInstruction;

  const body: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: combinedSystem }],
    },
    contents: withoutAnthropicParts(withoutOpenAiParts(opts.contents)),
    ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    ...(opts.cacheControlOff && isGemini4Model(opts.model) ? { cacheControl: CACHE_CONTROL_OFF } : {}),
  };

  const res = await invokeFetch(
    opts.fetchImpl,
    `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(opts.model)}:streamGenerateContent?alt=sse`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'x-goog-api-key': opts.apiKey,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    },
  );

  if (!res.ok) {
    const rawText = await res.text().catch(() => '');
    let parsed: GenerateContentResponse = {};
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText) as GenerateContentResponse;
      } catch {
        parsed = {};
      }
    }
    const errMsg = parsed.error?.message || rawText.slice(0, 260) || `HTTP ${res.status}`;
    return { ok: false, status: res.status, message: errMsg };
  }

  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!res.body || contentType.includes('application/json')) {
    const rawText = await res.text().catch(() => '');
    let parsed: GenerateContentResponse = {};
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText) as GenerateContentResponse;
      } catch {
        parsed = {};
      }
    }
    const parts = parsed.candidates?.[0]?.content?.parts ?? [];
    const hasToolCalls = parts.some((p) => Boolean(p.functionCall?.name));
    if (!hasToolCalls) {
      const visible = extractVisibleText(parts);
      if (visible) opts.onTextDelta(visible);
    }
    return { ok: true, data: parsed };
  }

  const accumulatedParts: GeminiContentPart[] = [];
  let finishReason: string | undefined;
  let promptFeedback: GenerateContentResponse['promptFeedback'];
  let usageMetadata: GenerateContentResponse['usageMetadata'];
  let streamError: { status: number; message: string } | undefined;
  let sseChunkCount = 0;
  let sawFunctionCall = false;

  const processDataLine = (data: string): void => {
    if (!data || data === '[DONE]') return;
    let chunk: GenerateContentResponse;
    try {
      chunk = JSON.parse(data) as GenerateContentResponse;
    } catch {
      return;
    }
    sseChunkCount += 1;
    if (chunk.error) {
      streamError = {
        status: typeof chunk.error.code === 'number' ? chunk.error.code : 502,
        message: chunk.error.message || chunk.error.status || 'Upstream Gemini stream error',
      };
    }
    if (chunk.promptFeedback) {
      promptFeedback = chunk.promptFeedback;
    }
    if (chunk.usageMetadata) {
      usageMetadata = chunk.usageMetadata;
    }
    const candidate = chunk.candidates?.[0];
    if (candidate?.finishReason) finishReason = candidate.finishReason;
    const parts = candidate?.content?.parts;
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      accumulatedParts.push(part);
      if (part.functionCall?.name) {
        sawFunctionCall = true;
      } else if (!sawFunctionCall && part.thought !== true && typeof part.text === 'string' && part.text.length > 0) {
        opts.onTextDelta(part.text);
      }
    }
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const normalized = buffer.replace(/\r\n/g, '\n');
      const lines = normalized.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        processDataLine(line.slice(5).trim());
      }
    }
    buffer += decoder.decode();
    for (const rawLine of buffer.replace(/\r\n/g, '\n').split('\n')) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      processDataLine(line.slice(5).trim());
    }
  } finally {
    reader.releaseLock();
  }

  if (streamError && accumulatedParts.length === 0) {
    console.error(
      '[edge-chat] stream_error',
      JSON.stringify({
        model: opts.model,
        thinkingLevel: opts.thinkingLevel ?? null,
        status: streamError.status,
        message: streamError.message,
        sseChunkCount,
      }),
    );
    return { ok: false, status: streamError.status, message: streamError.message };
  }

  const visibleChars = extractVisibleText(accumulatedParts).length;
  if (!sawFunctionCall && visibleChars === 0) {
    const thoughtPartsCount = accumulatedParts.filter((p) => p.thought === true).length;
    console.warn(
      '[edge-chat] empty_stream_output',
      JSON.stringify({
        model: opts.model,
        thinkingLevel: opts.thinkingLevel ?? null,
        contentType,
        sseChunkCount,
        partsCount: accumulatedParts.length,
        thoughtPartsCount,
        finishReason: finishReason ?? null,
        blockReason: promptFeedback?.blockReason ?? null,
        blockReasonMessage: promptFeedback?.blockReasonMessage ?? null,
        streamError: streamError?.message ?? null,
      }),
    );
  }

  return {
    ok: true,
    data: {
      candidates: [
        {
          content: { role: 'model', parts: accumulatedParts },
          ...(finishReason ? { finishReason } : {}),
        },
      ],
      ...(promptFeedback ? { promptFeedback } : {}),
      ...(usageMetadata ? { usageMetadata } : {}),
    },
  };
}

/**
 * Executes a multi-round Gemini `:generateContent` tool-calling loop directly on the edge.
 * Automatically falls back from the primary model to `fallbackModel` on HTTP 400/404.
 * When `onTextDelta` is supplied, uses `:streamGenerateContent?alt=sse` for instant TTFT.
 */
export async function runEdgeChatTurn(input: EdgeChatTurnInput): Promise<EdgeChatTurnResult> {
  const fetchImpl = input.fetchImpl;
  const maxRounds = Math.max(1, Math.min(input.maxRounds ?? DEFAULT_MAX_ROUNDS, 12));
  const timeoutMs = Math.max(3_000, input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const toolTimeoutMs =
    typeof input.toolTimeoutMs === 'number' && input.toolTimeoutMs > 0
      ? input.toolTimeoutMs
      : DEFAULT_TOOL_TIMEOUT_MS;
  const maxToolResultChars =
    typeof input.maxToolResultChars === 'number' && input.maxToolResultChars > 0
      ? input.maxToolResultChars
      : DEFAULT_MAX_TOOL_RESULT_CHARS;
  const fallbackModel = input.fallbackModel ?? FALLBACK_EDGE_CHAT_MODEL;

  let activeModel = input.model?.trim() || DEFAULT_EDGE_CHAT_MODEL;
  let activeThinkingLevel: ThinkingLevel | undefined = input.thinkingLevel;
  let triedFallback = activeModel === fallbackModel;

  const tools =
    input.functionDeclarations.length > 0
      ? [{ functionDeclarations: input.functionDeclarations }]
      : undefined;

  const conversationContents: GeminiContent[] = input.contents.map((c) => ({
    role: c.role,
    parts: [...c.parts],
  }));

  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => {
    controller.abort(new Error('edge_chat_timeout'));
  }, timeoutMs);

  const startedAt = Date.now();
  let roundSignal = controller.signal;
  let streamedText = false;
  const onTextDelta = input.onTextDelta
    ? (delta: string) => {
        streamedText = true;
        input.onTextDelta!(delta);
      }
    : undefined;

  let roundsUsed = 0;
  let toolCallsUsed = 0;
  let cumulativeUsage: LlmUsageMetrics = emptyLlmUsage();
  const recordUsage = (data: GenerateContentResponse | undefined, modelName = activeModel) => {
    const u = data?.usageMetadata;
    if (!u) return;
    cumulativeUsage = addLlmUsage(cumulativeUsage, extractGeminiUsage(u, modelName));
  };
  const usageSnapshot = (): { usage: LlmUsageMetrics } | Record<string, never> =>
    cumulativeUsage.inputTokens > 0 || cumulativeUsage.outputTokens > 0
      ? { usage: cumulativeUsage }
      : {};
  const executedToolCalls = new Set<string>();

  const invokeModel = (
    modelName: string,
    thinking: ThinkingLevel | undefined,
    roundContents: GeminiContent[],
    roundTools?: Array<Record<string, unknown>>,
  ) =>
    onTextDelta
      ? callGenerateContentStream({
          fetchImpl,
          apiKey: input.apiKey,
          openaiApiKey: input.openaiApiKey,
          anthropicApiKey: input.anthropicApiKey,
          model: modelName,
          thinkingLevel: thinking,
          systemInstruction: input.systemInstruction,
          ...(input.semiStaticSystemInstruction
            ? { semiStaticSystemInstruction: input.semiStaticSystemInstruction }
            : {}),
          contents: roundContents,
          tools: roundTools,
          ...(input.promptCacheKey ? { promptCacheKey: input.promptCacheKey } : {}),
          ...(input.promptCacheTtl ? { promptCacheTtl: input.promptCacheTtl } : {}),
          ...(input.cacheControlOff ? { cacheControlOff: true } : {}),
          onTextDelta,
          signal: roundSignal,
        })
      : callGenerateContent({
          fetchImpl,
          apiKey: input.apiKey,
          openaiApiKey: input.openaiApiKey,
          anthropicApiKey: input.anthropicApiKey,
          model: modelName,
          thinkingLevel: thinking,
          systemInstruction: input.systemInstruction,
          ...(input.semiStaticSystemInstruction
            ? { semiStaticSystemInstruction: input.semiStaticSystemInstruction }
            : {}),
          contents: roundContents,
          tools: roundTools,
          ...(input.promptCacheKey ? { promptCacheKey: input.promptCacheKey } : {}),
          ...(input.promptCacheTtl ? { promptCacheTtl: input.promptCacheTtl } : {}),
          ...(input.cacheControlOff ? { cacheControlOff: true } : {}),
          signal: roundSignal,
        });

  /** Runs one round, or returns null when it is still silent at `answerByMs` and tools already ran. */
  const invokeRound = async (): Promise<Awaited<ReturnType<typeof invokeModel>> | null> => {
    if (input.answerByMs === undefined || toolCallsUsed === 0) {
      return invokeModel(activeModel, activeThinkingLevel, conversationContents, tools);
    }
    const left = input.answerByMs - (Date.now() - startedAt);
    if (left <= 0) return null;
    const roundController = new AbortController();
    const forwardAbort = () => roundController.abort(controller.signal.reason);
    controller.signal.addEventListener('abort', forwardAbort);
    streamedText = false;
    let late = false;
    const lateTimer = setTimeout(() => {
      if (streamedText) return;
      late = true;
      roundController.abort(new Error('edge_chat_round_late'));
    }, left);
    roundSignal = roundController.signal;
    try {
      return await invokeModel(activeModel, activeThinkingLevel, conversationContents, tools);
    } catch (err) {
      if (late) return null;
      throw err;
    } finally {
      clearTimeout(lateTimer);
      controller.signal.removeEventListener('abort', forwardAbort);
      roundSignal = controller.signal;
    }
  };

  try {
    for (let round = 1; round <= maxRounds; round += 1) {
      roundsUsed = round;
      if (input.onBeforeRound) {
        await input.onBeforeRound();
      }

      const roundRes = await invokeRound();
      if (!roundRes) break;
      let apiRes = roundRes;

      // Bad request, unknown model, rate limit or outage: nothing was streamed yet, so another model can take over.
      if (!apiRes.ok && !triedFallback && fallbackModel !== activeModel && MODEL_FALLBACK_STATUSES.has(apiRes.status)) {
        triedFallback = true;
        activeModel = fallbackModel;
        // Helium thinks at `high` when no level is sent.
        activeThinkingLevel = fallbackModel === DEFAULT_EDGE_CHAT_MODEL ? 'low' : undefined;
        apiRes = await invokeModel(activeModel, activeThinkingLevel, conversationContents, tools);
      }

      if (!apiRes.ok) {
        console.error(
          '[edge-chat] model_error',
          JSON.stringify({
            model: activeModel,
            thinkingLevel: activeThinkingLevel ?? null,
            round,
            status: apiRes.status,
            message: apiRes.message,
          }),
        );
        return {
          ok: false,
          reply: '',
          suppressed: false,
          roundsUsed,
          toolCallsUsed,
          modelUsed: activeModel,
          ...usageSnapshot(),
          error: `${isAnthropicEdgeModel(activeModel) ? 'Anthropic' : isOpenAiEdgeModel(activeModel) ? 'OpenAI' : 'Gemini'} error (${apiRes.status}): ${apiRes.message}`,
        };
      }

      recordUsage(apiRes.data);
      let candidate = apiRes.data.candidates?.[0];
      let modelParts = candidate?.content?.parts ?? [];
      let functionCalls = modelParts
        .map((p) => p.functionCall)
        .filter(
          (fc): fc is { name: string; args?: Record<string, unknown>; id?: string } =>
            Boolean(fc && typeof fc.name === 'string' && fc.name.trim() !== ''),
        );

      // Recover when Gemini returns HTTP 200 with zero visible text and zero tool calls
      // (e.g. promptFeedback.blockReason=PROHIBITED_CONTENT from an older image/message in the
      // 24-turn window, thought-only parts, MALFORMED_FUNCTION_CALL, or empty SSE on low thinking).
      if (functionCalls.length === 0 && extractVisibleText(modelParts) === '') {
        const firstFinish = candidate?.finishReason ?? null;
        const firstBlock = apiRes.data.promptFeedback?.blockReason ?? null;
        const thoughtParts = modelParts.filter((p) => p.thought === true).length;
        console.warn(
          '[edge-chat] empty_turn_recovering',
          JSON.stringify({
            model: activeModel,
            thinkingLevel: activeThinkingLevel ?? null,
            round,
            finishReason: firstFinish,
            blockReason: firstBlock,
            partsCount: modelParts.length,
            thoughtParts,
          }),
        );

        const retryThinking: ThinkingLevel | undefined =
          activeThinkingLevel === 'low' ? 'medium' : activeThinkingLevel;
        const dropToolsForRetry =
          firstFinish === 'MALFORMED_FUNCTION_CALL' || firstFinish === 'UNEXPECTED_TOOL_CALL';

        const tryApplyCandidate = (
          res: { ok: true; data: GenerateContentResponse } | { ok: false; status: number; message: string },
          stage: string,
          usedModel: string,
          usedThinking: ThinkingLevel | undefined,
        ): boolean => {
          if (!res.ok) return false;
          recordUsage(res.data, usedModel);
          const nextCandidate = res.data.candidates?.[0];
          const nextParts = nextCandidate?.content?.parts ?? [];
          const nextFcs = nextParts
            .map((p) => p.functionCall)
            .filter(
              (fc): fc is { name: string; args?: Record<string, unknown>; id?: string } =>
                Boolean(fc && typeof fc.name === 'string' && fc.name.trim() !== ''),
            );
          if (nextFcs.length > 0 || extractVisibleText(nextParts) !== '') {
            apiRes = res;
            candidate = nextCandidate;
            modelParts = nextParts;
            functionCalls = nextFcs;
            activeModel = usedModel;
            activeThinkingLevel = usedThinking;
            console.info(
              '[edge-chat] empty_turn_recovered',
              JSON.stringify({
                stage,
                model: usedModel,
                thinkingLevel: usedThinking ?? null,
                originalBlockReason: firstBlock,
                originalFinishReason: firstFinish,
              }),
            );
            return true;
          }
          return false;
        };

        let recovered = false;

        if (firstBlock) {
          // Prompt was blocked by Gemini safety/prohibited-content filter (often caused by an older
          // image or turn still sitting in the 24-message window). Progressively strip old media
          // and trim history so a single earlier turn can never brick the entire conversation.
          const stages = buildBlockRecoveryStages(conversationContents, input.systemInstruction);
          for (const s of stages) {
            const stageRes = await callGenerateContent({
              fetchImpl,
              apiKey: input.apiKey,
              openaiApiKey: input.openaiApiKey,
              anthropicApiKey: input.anthropicApiKey,
              model: activeModel,
              thinkingLevel: retryThinking,
              systemInstruction: s.systemInstruction,
              contents: s.contents,
              tools: s.dropTools ? undefined : tools,
              cacheControlOff: true,
              signal: controller.signal,
            });
            if (tryApplyCandidate(stageRes, s.stage, activeModel, retryThinking)) {
              conversationContents.splice(0, conversationContents.length, ...s.contents);
              recovered = true;
              break;
            }
            console.warn(
              '[edge-chat] block_recovery_stage_failed',
              JSON.stringify({
                stage: s.stage,
                model: activeModel,
                ok: stageRes.ok,
                blockReason: stageRes.ok ? (stageRes.data.promptFeedback?.blockReason ?? null) : null,
                finishReason: stageRes.ok ? (stageRes.data.candidates?.[0]?.finishReason ?? null) : null,
              }),
            );
          }
        } else {
          const retryRes = await callGenerateContent({
            fetchImpl,
            apiKey: input.apiKey,
            openaiApiKey: input.openaiApiKey,
            anthropicApiKey: input.anthropicApiKey,
            model: activeModel,
            thinkingLevel: retryThinking,
            systemInstruction: input.systemInstruction,
            ...(input.semiStaticSystemInstruction
              ? { semiStaticSystemInstruction: input.semiStaticSystemInstruction }
              : {}),
            contents: conversationContents,
            tools: dropToolsForRetry ? undefined : tools,
            signal: controller.signal,
          });
          recovered = tryApplyCandidate(retryRes, 'non_stream_retry', activeModel, retryThinking);
        }

        if (!recovered && !triedFallback) {
          triedFallback = true;
          const fallbackContents = firstBlock
            ? (() => {
                const textOnly = stripInlineDataFromContents(conversationContents, false);
                const lastUser = [...textOnly].reverse().find((c) => c.role === 'user');
                return lastUser ? [lastUser] : conversationContents;
              })()
            : conversationContents;
          const fbRes = await callGenerateContent({
            fetchImpl,
            apiKey: input.apiKey,
            openaiApiKey: input.openaiApiKey,
            anthropicApiKey: input.anthropicApiKey,
            model: fallbackModel,
            // Helium thinks at `high` when no level is sent.
            ...(fallbackModel === DEFAULT_EDGE_CHAT_MODEL ? { thinkingLevel: 'low' as const } : {}),
            systemInstruction: firstBlock
              ? MINIMAL_CHAT_INSTRUCTION
              : input.systemInstruction,
            ...(!firstBlock && input.semiStaticSystemInstruction
              ? { semiStaticSystemInstruction: input.semiStaticSystemInstruction }
              : {}),
            contents: fallbackContents,
            tools: dropToolsForRetry || firstBlock ? undefined : tools,
            signal: controller.signal,
          });
          tryApplyCandidate(fbRes, 'fallback_model', fallbackModel, undefined);
        }
      }

      if (!Array.isArray(modelParts) || modelParts.length === 0) {
        console.error(
          '[edge-chat] empty_turn_exhausted',
          JSON.stringify({
            model: activeModel,
            thinkingLevel: activeThinkingLevel ?? null,
            round,
            finishReason: candidate?.finishReason ?? null,
            blockReason: apiRes.data.promptFeedback?.blockReason ?? null,
          }),
        );
        return {
          ok: true,
          reply: '',
          suppressed: true,
          roundsUsed,
          toolCallsUsed,
          modelUsed: activeModel,
        };
      }

      if (functionCalls.length === 0) {
        const reply = extractVisibleText(modelParts);
        return {
          ok: true,
          reply,
          suppressed: isNoReplySentinel(reply),
          roundsUsed,
          toolCallsUsed,
          modelUsed: activeModel,
          ...usageSnapshot(),
        };
      }

      if (input.canRunTool && functionCalls.some((fc) => !input.canRunTool!(fc.name))) {
        return {
          ok: false,
          reply: '',
          suppressed: false,
          roundsUsed,
          toolCallsUsed,
          modelUsed: activeModel,
          ...usageSnapshot(),
          error: 'tool_not_allowed',
        };
      }

      // Preserve model parts verbatim (including thought parts and thoughtSignature).
      conversationContents.push({
        role: 'model',
        parts: modelParts,
      });

      toolCallsUsed += functionCalls.length;
      const hasBackgroundTool = functionCalls.some(
        (call) => call.name !== 'send_message' && call.name !== 'reply_to_message',
      );
      if (hasBackgroundTool) {
        input.onTypingChange?.(false);
      }
      const runOneCall = async (call: { name: string; args?: Record<string, unknown>; id?: string }) => {
        const args =
          typeof call.args === 'object' && call.args !== null && !Array.isArray(call.args)
            ? call.args
            : {};
        const callKey = makeToolCallKey(call.name, args);
        if (executedToolCalls.has(callKey)) {
          return {
            call,
            response: {
              error:
                'Duplicate tool call already executed with identical arguments in this turn. Use the earlier result, try different arguments/tools, or ask the user one brief clarifying question.',
            },
          };
        }
        executedToolCalls.add(callKey);
        const perToolTimeout = input.toolTimeouts?.[call.name];
        const effectiveTimeoutMs =
          typeof perToolTimeout === 'number' && perToolTimeout > 0
            ? perToolTimeout
            : toolTimeoutMs;
        const raw = await executeToolWithTimeout(
          input.executeTool,
          call.name,
          args,
          effectiveTimeoutMs,
          input.onToolTimeout,
        );
        return { call, response: truncateToolResult(raw, maxToolResultChars) };
      };

      // Deliver any send_message calls first so short confirmations ("on it") appear before slow tools finish.
      const toolResults = new Array<{ call: { name: string; args?: Record<string, unknown>; id?: string }; response: Record<string, unknown> }>(functionCalls.length);
      const messageIndices: number[] = [];
      const otherIndices: number[] = [];
      for (let i = 0; i < functionCalls.length; i += 1) {
        if (functionCalls[i]!.name === 'send_message') messageIndices.push(i);
        else otherIndices.push(i);
      }
      if (messageIndices.length > 0) {
        const msgResults = await Promise.all(messageIndices.map((i) => runOneCall(functionCalls[i]!)));
        for (let j = 0; j < messageIndices.length; j += 1) toolResults[messageIndices[j]!] = msgResults[j]!;
      }
      if (otherIndices.length > 0) {
        const otherResults = await Promise.all(otherIndices.map((i) => runOneCall(functionCalls[i]!)));
        for (let j = 0; j < otherIndices.length; j += 1) toolResults[otherIndices[j]!] = otherResults[j]!;
      }

      conversationContents.push({
        role: 'user',
        parts: toolResults.map(({ call, response }) => ({
          functionResponse: {
            name: call.name,
            response,
            ...(call.id ? { id: call.id } : {}),
          },
        })),
      });
    }

    // If we exhausted tool rounds or time, ask for one final plain-text answer with no tools.
    input.onTypingChange?.(true);
    const finalRes = await callGenerateContent({
      fetchImpl,
      apiKey: input.apiKey,
      openaiApiKey: input.openaiApiKey,
      anthropicApiKey: input.anthropicApiKey,
      model: activeModel,
      thinkingLevel: activeThinkingLevel,
      systemInstruction: input.systemInstruction,
      ...(input.semiStaticSystemInstruction
        ? { semiStaticSystemInstruction: input.semiStaticSystemInstruction }
        : {}),
      contents: [
        ...conversationContents,
        {
          role: 'user',
          parts: [
            {
              text: 'Stop calling tools now and reply directly to the user in 1 to 2 crisp plain-text sentences based on what you found.',
            },
          ],
        },
      ],
      cacheControlOff: true,
      signal: controller.signal,
    });

    if (finalRes.ok) {
      recordUsage(finalRes.data);
      const parts = finalRes.data.candidates?.[0]?.content?.parts ?? [];
      const reply = extractVisibleText(parts);
      if (reply) {
        return {
          ok: true,
          reply,
          suppressed: isNoReplySentinel(reply),
          roundsUsed: roundsUsed + 1,
          toolCallsUsed,
          modelUsed: activeModel,
          ...usageSnapshot(),
        };
      }
    }

    return {
      ok: false,
      reply: '',
      suppressed: false,
      roundsUsed,
      toolCallsUsed,
      modelUsed: activeModel,
      error: 'Exceeded maximum tool-calling rounds.',
    };
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'AbortError' || err.message === 'edge_chat_timeout');
    return {
      ok: false,
      reply: '',
      suppressed: false,
      roundsUsed,
      toolCallsUsed,
      modelUsed: activeModel,
      error: isTimeout ? 'Request timed out.' : err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeoutTimer);
  }
}

/**
 * Isolated 1-shot Gemini call with Google Search grounding so `functionDeclarations`
 * and `google_search` are never mixed in the same `:generateContent` request.
 * Always runs at `low` thinking with a compact output budget and short in-isolate
 * cache so everyday lookups return Alexa-fast.
 */
export async function runEdgeWebSearch(
  apiKey: string,
  query: string,
  opts?: {
    model?: string;
    thinkingLevel?: ThinkingLevel;
    fallbackModel?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    bypassCache?: boolean;
    now?: number;
    exaApiKey?: string;
    db?: D1Database;
    googleMonthlyLimit?: number;
    /** Force live/fresh routing (prefers free Google Search grounding under 5k/mo, else Exa `auto`). */
    fresh?: boolean;
    /** Prefer Google Search grounding first while under the free monthly cap. */
    preferGoogle?: boolean;
    /** Optional user location for localized Exa `/search` (`userLocation`). */
    location?: UserLocation | null;
  },
): Promise<Record<string, unknown>> {
  const cleaned = query.trim();
  if (!cleaned) return { error: 'query is required' };

  const now = opts?.now ?? Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const countryTag =
    typeof opts?.location?.country === 'string' && /^[A-Za-z]{2}$/.test(opts.location.country.trim())
      ? opts.location.country.trim().toUpperCase()
      : '';
  const cacheKey = `${cleaned.toLowerCase().replace(/\s+/g, ' ')}${countryTag ? `|${countryTag}` : ''}`;
  const cfCache = opts?.bypassCache || opts?.fetchImpl ? null : edgeCacheBucket();
  if (!opts?.bypassCache) {
    const cached = webSearchCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
    if (cfCache) {
      try {
        const hit = await cfCache.match(edgeSearchCacheRequest(cacheKey, today));
        if (hit) {
          const parsed = (await hit.json().catch(() => null)) as Record<string, unknown> | null;
          if (parsed && typeof parsed.summary === 'string') {
            webSearchCache.set(cacheKey, { result: parsed, expiresAt: now + WEB_SEARCH_CACHE_TTL_MS });
            return parsed;
          }
        }
      } catch {
        // Non-fatal: fall through to live lookup.
      }
    }
  }

  const fetchImpl = opts?.fetchImpl;
  const fallbackModel = opts?.fallbackModel ?? standardAgentModel(now);
  const systemInstruction = `Run at most one concise web search query and return a concise, factual summary (2 to 4 short sentences) with key numbers, dates, or names. Today is ${today}, which is newer than your training data: always trust and prefer the newest official docs or announcements from search results over older articles or memory, and note clearly if a queried product was not covered. Plain text only.`;
  const exaApiKey = opts?.exaApiKey?.trim() || '';
  const monthlyLimit = opts?.googleMonthlyLimit ?? GOOGLE_GROUNDING_FREE_MONTHLY_LIMIT;
  const timeoutMs = opts?.timeoutMs ?? WEB_SEARCH_TIMEOUT_MS;

  const cacheAndReturn = (payload: Record<string, unknown>, hasSummary: boolean): Record<string, unknown> => {
    if (!opts?.bypassCache && hasSummary) {
      if (webSearchCache.size >= MAX_WEB_SEARCH_CACHE_ENTRIES) {
        const oldest = webSearchCache.keys().next().value;
        if (oldest !== undefined) webSearchCache.delete(oldest);
      }
      webSearchCache.set(cacheKey, {
        result: payload,
        expiresAt: now + WEB_SEARCH_CACHE_TTL_MS,
      });
      if (cfCache) {
        void cfCache
          .put(
            edgeSearchCacheRequest(cacheKey, today),
            new Response(JSON.stringify(payload), {
              headers: {
                'content-type': 'application/json',
                'cache-control': `public, max-age=${WEB_SEARCH_CACHE_TTL_SECONDS}`,
              },
            }),
          )
          .catch(() => {});
      }
    }
    return payload;
  };

  const runExa = async (
    searchType: 'lite' | 'auto',
    reason: 'exa_primary' | 'monthly_limit_reached' | 'no_gemini_key' | `gemini_${number}`,
  ): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; error: string }> => {
    const exaRes = await runExaLiteSearch(exaApiKey, cleaned, {
      today,
      searchType,
      ...(opts?.location ? { location: opts.location } : {}),
      reason,
      fetchImpl,
      timeoutMs,
    });
    if (!exaRes.ok) return exaRes;
    const summary = typeof exaRes.payload.summary === 'string' ? exaRes.payload.summary : '';
    return {
      ok: true,
      payload: cacheAndReturn(exaRes.payload, Boolean(summary && summary !== 'No results found.')),
    };
  };

  const runGoogleGrounding = async (): Promise<
    { ok: true; payload: Record<string, unknown> } | { ok: false; status?: number; error: string }
  > => {
    let activeModel = opts?.model?.trim() || LIGHT_UTILITY_MODEL;
    // Flash-Lite defaults to `minimal` thinking (near-zero thought tokens); larger models stay at `low`.
    let activeThinkingLevel: ThinkingLevel | undefined =
      opts?.thinkingLevel ?? (activeModel === LIGHT_UTILITY_MODEL ? 'minimal' : 'low');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    try {
      let res = await callGenerateContent({
        fetchImpl,
        apiKey: trimmedGeminiKey,
        model: activeModel,
        thinkingLevel: activeThinkingLevel,
        systemInstruction,
        contents: [{ role: 'user', parts: [{ text: cleaned }] }],
        tools: [{ google_search: {} }],
        maxOutputTokens: 2_048,
        ...(isGemini4Model(activeModel) ? { cacheControl: CACHE_CONTROL_OFF } : {}),
        signal: controller.signal,
      });

      if (!res.ok && activeModel !== fallbackModel && (res.status === 400 || res.status === 404)) {
        activeModel = fallbackModel;
        activeThinkingLevel = supportsThinkingLevel(activeModel)
          ? activeModel === LIGHT_UTILITY_MODEL
            ? 'minimal'
            : 'low'
          : undefined;
        res = await callGenerateContent({
          fetchImpl,
          apiKey: trimmedGeminiKey,
          model: activeModel,
          thinkingLevel: activeThinkingLevel,
          systemInstruction,
          contents: [{ role: 'user', parts: [{ text: cleaned }] }],
          tools: [{ google_search: {} }],
          maxOutputTokens: 2_048,
          ...(isGemini4Model(activeModel) ? { cacheControl: CACHE_CONTROL_OFF } : {}),
          signal: controller.signal,
        });
      }

      if (!res.ok) {
        return { ok: false, status: res.status, error: `Web search failed (${res.status}): ${res.message}` };
      }

      const candidate = res.data.candidates?.[0];
      const executedQueries = (candidate?.groundingMetadata?.webSearchQueries ?? []).filter(
        (q): q is string => typeof q === 'string' && q.trim().length > 0,
      );
      const googleSearchQueries = Math.max(1, executedQueries.length);

      if (res.data.usageMetadata) {
        logLlmUsage({
          feature: 'web_search',
          model: activeModel,
          usage: extractGeminiUsage(res.data.usageMetadata, activeModel),
          latencyMs: Date.now() - startedAt,
          meta: { provider: 'google', googleSearchQueries },
        });
      }

      if (opts?.db) {
        await recordGoogleGroundingUsage(opts.db, googleSearchQueries, now);
      }

      const parts = candidate?.content?.parts ?? [];
      const summary = extractVisibleText(parts);
      const seenSourceUrls = new Set<string>();
      const sources: Array<{ title: string; url: string }> = [];
      for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
        const url = typeof chunk?.web?.uri === 'string' ? chunk.web.uri.trim() : '';
        if (!url || !/^https?:\/\//i.test(url)) continue;
        const key = url.toLowerCase();
        if (seenSourceUrls.has(key)) continue;
        seenSourceUrls.add(key);
        const title = typeof chunk?.web?.title === 'string' && chunk.web.title.trim() ? chunk.web.title.trim() : url;
        sources.push({ title, url });
        if (sources.length >= 8) break;
      }
      const payload: Record<string, unknown> = {
        query: cleaned,
        // Without this, models doubt anything newer than their training data and search again for older facts.
        asOf: `${today}, live results. Trust them over what you remember, even when they are newer.`,
        summary: summary || 'No results found.',
        ...(sources.length > 0 ? { sources } : {}),
      };
      return { ok: true, payload: cacheAndReturn(payload, Boolean(summary)) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  };

  const trimmedGeminiKey = apiKey.trim();
  const wantsFresh = Boolean(opts?.fresh || opts?.preferGoogle || isFreshOrLiveSearchQuery(cleaned));

  // Route live/fresh/local queries to Google Search grounding first while within the 5k/mo free cap
  // (live index + $0 search fee), falling back to Exa `/search` `type: "auto"` when capped or errored.
  if (wantsFresh && trimmedGeminiKey) {
    const used = opts?.db ? await getGoogleGroundingMonthlyUsage(opts.db, now) : 0;
    if (used < monthlyLimit) {
      const gRes = await runGoogleGrounding();
      if (gRes.ok) return gRes.payload;
      if (exaApiKey) {
        const exaFallback = await runExa('auto', `gemini_${gRes.status ?? 500}`);
        if (exaFallback.ok) return exaFallback.payload;
      }
      return { error: gRes.error };
    }
    if (exaApiKey) {
      const exaCapped = await runExa('auto', 'monthly_limit_reached');
      if (exaCapped.ok) return exaCapped.payload;
      return { error: exaCapped.error };
    }
  }

  // Standard evergreen/docs/factual queries: prefer Exa `/search` `type: "lite"` ($4/1k, ~134ms p50,
  // clean direct URLs, zero redundant inner LLM synthesis) with free Google Search grounding fallback.
  let exaError: string | null = null;
  if (exaApiKey) {
    const exaRes = await runExa('lite', trimmedGeminiKey ? 'exa_primary' : 'no_gemini_key');
    if (exaRes.ok) return exaRes.payload;
    exaError = exaRes.error;
    if (!trimmedGeminiKey) return { error: exaError };
  }

  if (!trimmedGeminiKey) {
    return { error: 'Web search is not configured.' };
  }

  // If Google's free monthly query allotment is already spent and Exa was already tried, stop before $14/1k overage.
  if (exaApiKey && opts?.db) {
    const used = await getGoogleGroundingMonthlyUsage(opts.db, now);
    if (used >= monthlyLimit) {
      return { error: exaError ?? 'Web search quota reached.' };
    }
  }

  const googleRes = await runGoogleGrounding();
  return googleRes.ok ? googleRes.payload : { error: googleRes.error };
}
