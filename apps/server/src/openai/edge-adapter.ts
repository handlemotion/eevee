/**
 * Lets `runEdgeChatTurn` run a round on an OpenAI model. It speaks Gemini's request and response
 * shapes on the outside, so the tool loop, timeouts and fallbacks are the same for every model.
 */
import type { GeminiContent, GeminiContentPart, ThinkingLevel } from '../chat/edge-chat.js';

const RESPONSES_URL = 'https://api.openai.com/v1/responses';

export function isOpenAiEdgeModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith('gpt-');
}

type Item = Record<string, unknown>;

export interface OpenAiRoundData {
  candidates: Array<{ content: { role: string; parts: GeminiContentPart[] }; finishReason?: string }>;
  usageMetadata?: {
    promptTokenCount: number;
    cachedContentTokenCount: number;
    cacheWriteTokenCount: number;
    cacheWrite12hTokenCount?: number;
    candidatesTokenCount: number;
    thoughtsTokenCount: number;
    totalTokenCount: number;
  };
}

export type OpenAiRoundResult =
  | { ok: true; data: OpenAiRoundData }
  | { ok: false; status: number; message: string };

const CACHE_BREAKPOINT = { prompt_cache_breakpoint: { mode: 'explicit' } };
const CACHE_BREAKPOINT_30M = { prompt_cache_breakpoint: { mode: 'explicit', ttl: '30m' } };
const CACHE_BREAKPOINT_12H = { prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } };
const PROMPT_CACHE_EXPLICIT = { mode: 'explicit' as const };
const PROMPT_CACHE_IMPLICIT_30M = { mode: 'implicit' as const, ttl: '30m' as const };

function hasToolResponseTurn(contents: GeminiContent[]): boolean {
  return contents.some((c) => c.parts.some((p) => Boolean(p.functionResponse)));
}

/** Maps Eevee's ThinkingLevel to OpenAI's supported `reasoning.effort` values (`minimal` -> `none`). */
function toOpenAiReasoningEffort(level?: ThinkingLevel): 'none' | 'low' | 'medium' | 'high' {
  if (level === 'minimal') return 'none';
  if (level === 'low' || level === 'medium' || level === 'high') return level;
  return 'low';
}

/** Infrequent built-in tools whose full parameter schemas can be deferred via OpenAI `tool_search`. */
const DEFERRED_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  'request_payment_approval',
  'request_secure_input',
  'request_mcp_connection',
  'dismiss_pending_request',
  'pause_task',
  'cancel_task',
  'list_tasks',
  'send_task_attachment',
  'set_clipboard',
  'tv_control',
  'forget_memory',
  'save_person',
  'lookup_person',
  'schedule_check_in',
  'list_check_ins',
  'cancel_check_in',
  'list_timers',
  'cancel_timer',
]);

/** Minimum tool count before enabling OpenAI `tool_search` + `defer_loading`. */
const TOOL_SEARCH_MIN_TOOLS = 16;

function supportsToolSearch(model: string): boolean {
  const lower = model.trim().toLowerCase();
  // Supported on GPT-5.4+ and GPT-6.1 Terra / Sol / Astra; keep off ultra-light Luna.
  return lower.startsWith('gpt-') && !lower.includes('luna');
}

/** The output item a part came from. Replayed as is, so the model keeps its reasoning between tool rounds. */
function sourceItem(part: GeminiContentPart): Item | undefined {
  const item = part.openaiItem;
  return typeof item === 'object' && item !== null ? (item as Item) : undefined;
}

export function toOpenAiInput(
  systemInstruction: string,
  contents: GeminiContent[],
  opts?: {
    cacheControlOff?: boolean;
    promptCacheTtl?: '30m' | '12h';
    semiStaticSystemInstruction?: string;
  },
): Item[] {
  const markCache = !opts?.cacheControlOff;
  const hasToolRound = hasToolResponseTurn(contents);
  // Static global instructions keep 12h TTL; per-user semi-static context and moving history
  // stay at 30m (1.25x vs 2.5x) so memory/MCP updates never overpay 12h writes.
  const staticBreakpoint =
    hasToolRound && opts?.promptCacheTtl === '12h' ? CACHE_BREAKPOINT_12H : CACHE_BREAKPOINT;
  const historyBreakpoint = opts?.promptCacheTtl === '12h' || hasToolRound ? CACHE_BREAKPOINT_30M : CACHE_BREAKPOINT;
  // On round 1, the last typed message carries this turn's clock/context so the cached prefix ends
  // before it (`typed.at(-2)`). Once tool rounds begin, that user message is frozen and reused across
  // rounds 2..N, so the breakpoint advances to `typed.at(-1)`.
  const typed = contents.flatMap((c, i) => (c.role === 'user' && c.parts.some((p) => typeof p.text === 'string') ? [i] : []));
  const lastStable = markCache ? (hasToolRound ? typed.at(-1) : typed.at(-2)) : undefined;

  // Keep the most recent image turn at full/auto detail; downgrade older retained images to `detail: 'low'`.
  let lastImageTurnIdx = -1;
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    if (contents[i]!.role !== 'model' && contents[i]!.parts.some((p) => Boolean(p.inlineData?.data && p.inlineData.mimeType?.startsWith('image/')))) {
      lastImageTurnIdx = i;
      break;
    }
  }

  const semiStatic = opts?.semiStaticSystemInstruction?.trim();
  const developerContent: Item[] = [
    { type: 'input_text', text: systemInstruction, ...(markCache ? staticBreakpoint : {}) },
    ...(semiStatic
      ? [{ type: 'input_text', text: semiStatic, ...(markCache ? CACHE_BREAKPOINT_30M : {}) }]
      : []),
  ];

  const items: Item[] = [
    {
      type: 'message',
      role: 'developer',
      content: developerContent,
    },
  ];
  // Track pending function calls from the preceding model turn so callers that omit `functionResponse.id` still match `call_id`.
  const pendingCallIdsByName = new Map<string, string[]>();
  const recordPendingCall = (name: string, callId: string) => {
    const q = pendingCallIdsByName.get(name);
    if (q) q.push(callId);
    else pendingCallIdsByName.set(name, [callId]);
  };
  const consumePendingCallId = (name: string): string | undefined => {
    const q = pendingCallIdsByName.get(name);
    if (!q || q.length === 0) return undefined;
    return q.shift();
  };

  contents.forEach((turn, index) => {
    const isModel = turn.role === 'model';
    if (isModel) pendingCallIdsByName.clear();
    let content: Item[] = [];
    const flush = () => {
      if (content.length > 0) items.push({ type: 'message', role: isModel ? 'assistant' : 'user', content });
      content = [];
    };
    for (const part of turn.parts) {
      const item = sourceItem(part);
      if (item) {
        flush();
        items.push(item);
        if (item.type === 'function_call' && typeof item.name === 'string' && typeof item.call_id === 'string') {
          recordPendingCall(item.name, item.call_id);
        }
      } else if (part.functionCall?.name) {
        flush();
        const callId = part.functionCall.id ?? part.functionCall.name;
        recordPendingCall(part.functionCall.name, callId);
        items.push({
          type: 'function_call',
          call_id: callId,
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        });
      } else if (part.functionResponse) {
        flush();
        const callId =
          part.functionResponse.id ??
          consumePendingCallId(part.functionResponse.name) ??
          part.functionResponse.name;
        items.push({
          type: 'function_call_output',
          call_id: callId,
          output: JSON.stringify(part.functionResponse.response),
        });
      } else if (part.thought !== true && typeof part.text === 'string' && part.text.trim()) {
        content.push({ type: isModel ? 'output_text' : 'input_text', text: part.text });
      } else if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('image/') && !isModel) {
        content.push({
          type: 'input_image',
          image_url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
          ...(index < lastImageTurnIdx ? { detail: 'low' } : {}),
        });
      }
    }
    if (index === lastStable) {
      const last = content.filter((c) => c.type === 'input_text').at(-1);
      if (last) Object.assign(last, historyBreakpoint);
    }
    flush();
  });
  return items;
}

function toOpenAiTools(
  tools: Array<Record<string, unknown>> | undefined,
  opts?: { enableToolSearch?: boolean },
): Item[] {
  const flat: Item[] = (tools ?? []).flatMap((group) =>
    Array.isArray(group.functionDeclarations)
      ? (group.functionDeclarations as Array<{ name: string; description?: string; parameters?: unknown }>).map((d) => ({
          type: 'function',
          name: d.name,
          description: d.description || d.name,
          parameters: d.parameters ?? { type: 'object', properties: {} },
          strict: false,
        }))
      : [],
  );
  if (!opts?.enableToolSearch || flat.length < TOOL_SEARCH_MIN_TOOLS) return flat;

  let deferredCount = 0;
  const withDeferred = flat.map((tool) => {
    const name = String(tool.name ?? '');
    if (name.startsWith('mcp_') || DEFERRED_BUILTIN_TOOLS.has(name)) {
      deferredCount += 1;
      return { ...tool, defer_loading: true };
    }
    return tool;
  });
  if (deferredCount === 0) return flat;
  return [{ type: 'tool_search' }, ...withDeferred];
}

function toParts(output: Item[]): GeminiContentPart[] {
  return output.map((item): GeminiContentPart => {
    if (item.type === 'function_call') {
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(String(item.arguments || '{}'));
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch {
        // The tool answers with what is missing, and the model tries again.
      }
      return { functionCall: { name: String(item.name), args, id: String(item.call_id) }, openaiItem: item };
    }
    if (item.type === 'message') {
      const content = Array.isArray(item.content) ? (item.content as Item[]) : [];
      const text = content.map((c) => (typeof c.text === 'string' ? c.text : typeof c.refusal === 'string' ? c.refusal : '')).join('');
      return { text, openaiItem: item };
    }
    return { thought: true, openaiItem: item };
  });
}

function toRoundData(response: Item): OpenAiRoundData {
  const usage = response.usage as
    | {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: {
          cached_tokens?: number;
          cache_write_tokens?: number;
          cache_write_tokens_details?: { ttl_12h_tokens?: number; ttl_30m_tokens?: number };
        };
        output_tokens_details?: { reasoning_tokens?: number };
      }
    | undefined;
  const input = usage?.input_tokens ?? 0;
  const output = usage?.output_tokens ?? 0;
  const reasoning = usage?.output_tokens_details?.reasoning_tokens ?? 0;
  const cacheWrite12h = usage?.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens ?? 0;
  return {
    candidates: [
      {
        content: { role: 'model', parts: toParts(Array.isArray(response.output) ? (response.output as Item[]) : []) },
        ...(typeof response.status === 'string' ? { finishReason: response.status } : {}),
      },
    ],
    ...(usage
      ? {
          usageMetadata: {
            promptTokenCount: input,
            cachedContentTokenCount: usage.input_tokens_details?.cached_tokens ?? 0,
            cacheWriteTokenCount: usage.input_tokens_details?.cache_write_tokens ?? 0,
            ...(cacheWrite12h > 0 ? { cacheWrite12hTokenCount: cacheWrite12h } : {}),
            candidatesTokenCount: Math.max(0, output - reasoning),
            thoughtsTokenCount: reasoning,
            totalTokenCount: input + output,
          },
        }
      : {}),
  };
}

async function readStream(body: ReadableStream<Uint8Array>, onTextDelta: (delta: string) => void): Promise<OpenAiRoundResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const output: Item[] = [];
  let final: Item | undefined;
  let error: string | undefined;
  let buffer = '';
  let sawToolCall = false;
  const onLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    let event: Item;
    try {
      event = JSON.parse(line.slice(5)) as Item;
    } catch {
      return;
    }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      if (!sawToolCall && event.delta) onTextDelta(event.delta);
    } else if (event.type === 'response.output_item.added') {
      if ((event.item as Item | undefined)?.type === 'function_call') sawToolCall = true;
    } else if (event.type === 'response.output_item.done' && event.item) {
      output.push(event.item as Item);
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      final = event.response as Item;
    } else if (event.type === 'response.failed' || event.type === 'error') {
      const failed = ((event.response as Item | undefined)?.error ?? event.error ?? event) as Item;
      error = typeof failed.message === 'string' ? failed.message : 'OpenAI response failed';
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : (lines.pop() ?? '');
      lines.forEach(onLine);
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  if (error || !final) return { ok: false, status: 502, message: error ?? 'OpenAI stream ended early' };
  return { ok: true, data: toRoundData({ ...final, output: output.length > 0 ? output : final.output }) };
}

export async function callOpenAiRound(opts: {
  fetchImpl?: typeof fetch;
  openaiApiKey?: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  systemInstruction: string;
  /** Optional per-user semi-static system block cached at 30m separately from global 12h rules. */
  semiStaticSystemInstruction?: string;
  contents: GeminiContent[];
  tools?: Array<Record<string, unknown>>;
  maxOutputTokens?: number;
  /** Output verbosity (`low` by default for Eevee's short replies; pass `null` to omit). */
  verbosity?: 'low' | 'medium' | 'high' | null;
  /** Routing/isolation key for OpenAI prompt caching (skipped when `cacheControlOff` is true). */
  promptCacheKey?: string;
  /** Optional prompt cache TTL (`'30m'` default 1.25x write, or `'12h'` 2.5x write for global/sporadic prefixes). */
  promptCacheTtl?: '30m' | '12h';
  /** Disables explicit breakpoints so one-shot calls stay at 1.0x input with zero cache writes. */
  cacheControlOff?: boolean;
  onTextDelta?: (delta: string) => void;
  signal: AbortSignal;
}): Promise<OpenAiRoundResult> {
  if (!opts.openaiApiKey) return { ok: false, status: 503, message: 'OPENAI_API_KEY is not set' };
  const tools = toOpenAiTools(opts.tools, { enableToolSearch: supportsToolSearch(opts.model) });
  const verbosity = opts.verbosity === undefined ? 'low' : opts.verbosity;
  const hasToolRound = hasToolResponseTurn(opts.contents);
  // On round 1, stay strictly explicit so we never pay cache-write multipliers on the volatile trailing turn.
  // Once tool rounds begin (rounds 2..N), switch to `implicit` at 30m so OpenAI caches intermediate
  // `function_call_output` payloads at 0.05x on subsequent rounds while preserving the 12h static breakpoint.
  const promptCacheOptions = opts.cacheControlOff
    ? PROMPT_CACHE_EXPLICIT
    : hasToolRound
      ? PROMPT_CACHE_IMPLICIT_30M
      : opts.promptCacheTtl
        ? { mode: 'explicit' as const, ttl: opts.promptCacheTtl }
        : PROMPT_CACHE_EXPLICIT;
  let streamed = false;
  try {
    const res = await (opts.fetchImpl ?? globalThis.fetch)(RESPONSES_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.openaiApiKey}` },
      body: JSON.stringify({
        model: opts.model,
        input: toOpenAiInput(opts.systemInstruction, opts.contents, {
          ...(opts.cacheControlOff ? { cacheControlOff: true } : {}),
          ...(opts.promptCacheTtl ? { promptCacheTtl: opts.promptCacheTtl } : {}),
          ...(opts.semiStaticSystemInstruction ? { semiStaticSystemInstruction: opts.semiStaticSystemInstruction } : {}),
        }),
        ...(tools.length > 0 ? { tools } : {}),
        reasoning: { effort: toOpenAiReasoningEffort(opts.thinkingLevel) },
        ...(verbosity ? { text: { verbosity } } : {}),
        ...(opts.maxOutputTokens !== undefined ? { max_output_tokens: opts.maxOutputTokens } : {}),
        // Explicit mode stops OpenAI from auto-writing the volatile trailing turn at 1.25x/2.5x.
        prompt_cache_options: promptCacheOptions,
        ...(!opts.cacheControlOff && opts.promptCacheKey ? { prompt_cache_key: opts.promptCacheKey } : {}),
        store: false,
        ...(opts.onTextDelta ? { stream: true } : {}),
      }),
      signal: opts.signal,
    });
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      let message = raw.slice(0, 260) || `HTTP ${res.status}`;
      try {
        message = (JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? message;
      } catch {
        // Not JSON: keep the raw text.
      }
      // A bad or revoked key must not take the chat down: report it as an outage so Gemini takes over.
      return { ok: false, status: res.status === 401 || res.status === 403 ? 503 : res.status, message };
    }
    if (opts.onTextDelta && res.body && (res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const onTextDelta = opts.onTextDelta;
      const result = await readStream(res.body, (delta) => {
        streamed = true;
        onTextDelta(delta);
      });
      // Text already on screen cannot be taken back, so another model must not start over.
      if (!result.ok && streamed) throw new Error(result.message);
      return result;
    }
    const data = toRoundData((await res.json()) as Item);
    const parts = data.candidates[0]!.content.parts;
    if (opts.onTextDelta && !parts.some((p) => p.functionCall)) {
      const text = parts.map((p) => p.text ?? '').join('');
      if (text) opts.onTextDelta(text);
    }
    return { ok: true, data };
  } catch (err) {
    if (opts.signal.aborted || streamed) throw err;
    return { ok: false, status: 502, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Prepares a conversation for Gemini after an OpenAI model ran some of its rounds: drops what only
 * OpenAI can read, and marks its tool calls so Gemini does not reject them for having no signature.
 */
export function withoutOpenAiParts(contents: GeminiContent[]): GeminiContent[] {
  if (!contents.some((c) => c.parts.some(sourceItem))) return contents;
  return contents
    .map((c) => ({
      role: c.role,
      parts: c.parts.flatMap((part): GeminiContentPart[] => {
        if (!sourceItem(part)) return [part];
        const { openaiItem: _item, ...rest } = part;
        if (rest.thought) return [];
        return [rest.functionCall ? { ...rest, thoughtSignature: 'skip_thought_signature_validator' } : rest];
      }),
    }))
    .filter((c) => c.parts.length > 0);
}
