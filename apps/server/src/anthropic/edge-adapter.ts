/**
 * Lets `runEdgeChatTurn` run a round on an Anthropic Claude model (e.g. `claude-haiku-5-5`).
 * Speaks Gemini's request and response shapes on the outside so the tool loop, streaming,
 * timeouts, and cross-provider fallbacks work identically across Gemini, OpenAI, and Anthropic.
 */
import type { GeminiContent, GeminiContentPart, ThinkingLevel } from '../chat/edge-chat.js';

const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4_096;

export function isAnthropicEdgeModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith('claude-');
}

type Block = Record<string, unknown>;

export interface AnthropicRoundData {
  candidates: Array<{ content: { role: string; parts: GeminiContentPart[] }; finishReason?: string }>;
  usageMetadata?: {
    promptTokenCount: number;
    cachedContentTokenCount: number;
    cacheWriteTokenCount: number;
    cacheWrite1hTokenCount?: number;
    candidatesTokenCount: number;
    thoughtsTokenCount: number;
    totalTokenCount: number;
  };
}

export type AnthropicRoundResult =
  | { ok: true; data: AnthropicRoundData }
  | { ok: false; status: number; message: string };

const CACHE_5M = { type: 'ephemeral' as const };
const CACHE_1H = { type: 'ephemeral' as const, ttl: '1h' as const };

function sourceBlock(part: GeminiContentPart): Block | undefined {
  const block = part.anthropicBlock;
  return typeof block === 'object' && block !== null ? (block as Block) : undefined;
}

function toAnthropicTools(
  tools: Array<Record<string, unknown>> | undefined,
  opts?: { cacheControlOff?: boolean; staticTtl?: '5m' | '1h' },
): Block[] {
  const flat: Block[] = (tools ?? []).flatMap((group) =>
    Array.isArray(group.functionDeclarations)
      ? (group.functionDeclarations as Array<{ name: string; description?: string; parameters?: unknown }>).map((d) => ({
          name: d.name,
          description: d.description || d.name,
          input_schema: d.parameters ?? { type: 'object', properties: {} },
        }))
      : [],
  );
  if (flat.length > 0 && !opts?.cacheControlOff) {
    flat[flat.length - 1] = {
      ...flat[flat.length - 1]!,
      cache_control: opts?.staticTtl === '1h' ? CACHE_1H : CACHE_5M,
    };
  }
  return flat;
}

export function toAnthropicMessages(
  contents: GeminiContent[],
  opts?: { cacheControlOff?: boolean },
): Array<{ role: 'user' | 'assistant'; content: Block[] }> {
  const markCache = !opts?.cacheControlOff;
  const toolResultTurns = contents.flatMap((c, i) =>
    c.role === 'user' && c.parts.some((p) => Boolean(p.functionResponse)) ? [i] : [],
  );
  const lastToolResultTurn = markCache ? toolResultTurns.at(-1) : undefined;
  const typed = contents.flatMap((c, i) => (c.role === 'user' && c.parts.some((p) => typeof p.text === 'string') ? [i] : []));
  // On multi-round tool loops, move the single message cache breakpoint to the latest `tool_result`
  // so intermediate tool outputs are cached at 0.1x across rounds 2..N while staying within Anthropic's 4-breakpoint cap.
  const lastStable = markCache && lastToolResultTurn === undefined ? typed.at(-2) : undefined;

  const pendingIdsByName = new Map<string, string[]>();
  const recordCallId = (name: string, id: string) => {
    const q = pendingIdsByName.get(name);
    if (q) q.push(id);
    else pendingIdsByName.set(name, [id]);
  };
  const consumeCallId = (name: string): string | undefined => {
    const q = pendingIdsByName.get(name);
    if (!q || q.length === 0) return undefined;
    return q.shift();
  };

  const messages: Array<{ role: 'user' | 'assistant'; content: Block[] }> = [];

  contents.forEach((turn, index) => {
    const role: 'user' | 'assistant' = turn.role === 'model' ? 'assistant' : 'user';
    if (role === 'assistant') pendingIdsByName.clear();
    const blocks: Block[] = [];

    for (const part of turn.parts) {
      const preserved = sourceBlock(part);
      if (preserved && role === 'assistant') {
        blocks.push(preserved);
        if (preserved.type === 'tool_use' && typeof preserved.name === 'string' && typeof preserved.id === 'string') {
          recordCallId(preserved.name, preserved.id);
        }
        continue;
      }
      if (part.functionCall?.name && role === 'assistant') {
        const id = part.functionCall.id ?? `toolu_${index}_${blocks.length}`;
        recordCallId(part.functionCall.name, id);
        blocks.push({
          type: 'tool_use',
          id,
          name: part.functionCall.name,
          input: part.functionCall.args ?? {},
        });
      } else if (part.functionResponse && role === 'user') {
        const toolUseId =
          part.functionResponse.id ??
          consumeCallId(part.functionResponse.name) ??
          `toolu_${part.functionResponse.name}`;
        blocks.push({
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: JSON.stringify(part.functionResponse.response),
        });
      } else if (part.thought !== true && typeof part.text === 'string' && part.text.trim()) {
        blocks.push({ type: 'text', text: part.text });
      } else if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('image/') && role === 'user') {
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: part.inlineData.mimeType,
            data: part.inlineData.data,
          },
        });
      }
    }

    if (blocks.length === 0) return;

    if (index === lastToolResultTurn) {
      const lastToolResult = [...blocks].reverse().find((b) => b.type === 'tool_result');
      if (lastToolResult) lastToolResult.cache_control = CACHE_5M;
    } else if (index === lastStable) {
      const lastText = [...blocks].reverse().find((b) => b.type === 'text');
      if (lastText) lastText.cache_control = CACHE_5M;
    }

    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  });

  while (messages.length > 0 && messages[0]!.role !== 'user') {
    messages.shift();
  }
  return messages;
}

function toParts(content: Block[]): GeminiContentPart[] {
  const parts: GeminiContentPart[] = [];
  for (const block of content) {
    if (block.type === 'tool_use' && typeof block.name === 'string') {
      const args =
        typeof block.input === 'object' && block.input !== null && !Array.isArray(block.input)
          ? (block.input as Record<string, unknown>)
          : {};
      parts.push({
        functionCall: {
          name: block.name,
          args,
          ...(typeof block.id === 'string' ? { id: block.id } : {}),
        },
        anthropicBlock: block,
      });
    } else if (block.type === 'text' && typeof block.text === 'string') {
      parts.push({ text: block.text, anthropicBlock: block });
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      parts.push({ thought: true, anthropicBlock: block });
    }
  }
  return parts;
}

function toRoundData(payload: Block): AnthropicRoundData {
  const content = Array.isArray(payload.content) ? (payload.content as Block[]) : [];
  const usage = payload.usage as
    | {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_creation?: {
          ephemeral_1h_input_tokens?: number;
          ephemeral_5m_input_tokens?: number;
        };
      }
    | undefined;
  const uncached = Math.max(0, Math.trunc(Number(usage?.input_tokens ?? 0) || 0));
  const cached = Math.max(0, Math.trunc(Number(usage?.cache_read_input_tokens ?? 0) || 0));
  const cacheWrite = Math.max(0, Math.trunc(Number(usage?.cache_creation_input_tokens ?? 0) || 0));
  const cacheWrite1h = Math.max(0, Math.trunc(Number(usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0) || 0));
  const input = uncached + cached + cacheWrite;
  const output = Math.max(0, Math.trunc(Number(usage?.output_tokens ?? 0) || 0));

  return {
    candidates: [
      {
        content: { role: 'model', parts: toParts(content) },
        ...(typeof payload.stop_reason === 'string' ? { finishReason: payload.stop_reason } : {}),
      },
    ],
    ...(usage
      ? {
          usageMetadata: {
            promptTokenCount: input,
            cachedContentTokenCount: cached,
            cacheWriteTokenCount: cacheWrite,
            ...(cacheWrite1h > 0 ? { cacheWrite1hTokenCount: cacheWrite1h } : {}),
            candidatesTokenCount: output,
            thoughtsTokenCount: 0,
            totalTokenCount: input + output,
          },
        }
      : {}),
  };
}

async function readStream(
  body: ReadableStream<Uint8Array>,
  onTextDelta: (delta: string) => void,
): Promise<AnthropicRoundResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const blocks: Block[] = [];
  const toolInputJson = new Map<number, string>();
  let usage: Record<string, unknown> = {};
  let stopReason: string | undefined;
  let streamError: string | undefined;
  let sawToolUse = false;

  const onLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    let evt: Block;
    try {
      evt = JSON.parse(raw) as Block;
    } catch {
      return;
    }
    if (evt.type === 'error') {
      const errObj = (evt.error ?? evt) as Block;
      streamError = typeof errObj.message === 'string' ? errObj.message : 'Anthropic stream error';
    } else if (evt.type === 'message_start') {
      const msg = evt.message as { usage?: Record<string, unknown> } | undefined;
      if (msg?.usage) usage = { ...usage, ...msg.usage };
    } else if (evt.type === 'content_block_start') {
      const idx = typeof evt.index === 'number' ? evt.index : blocks.length;
      const cb = (evt.content_block ?? {}) as Block;
      if (cb.type === 'tool_use') {
        sawToolUse = true;
        toolInputJson.set(idx, '');
        blocks[idx] = { type: 'tool_use', id: cb.id, name: cb.name, input: {} };
      } else if (cb.type === 'text') {
        blocks[idx] = { type: 'text', text: typeof cb.text === 'string' ? cb.text : '' };
      } else if (cb.type === 'thinking') {
        blocks[idx] = { type: 'thinking', thinking: typeof cb.thinking === 'string' ? cb.thinking : '' };
      } else {
        blocks[idx] = { ...cb };
      }
    } else if (evt.type === 'content_block_delta') {
      const idx = typeof evt.index === 'number' ? evt.index : blocks.length - 1;
      const delta = (evt.delta ?? {}) as Block;
      const block = blocks[idx];
      if (!block) return;
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        block.text = `${String(block.text ?? '')}${delta.text}`;
        if (!sawToolUse && delta.text) onTextDelta(delta.text);
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        toolInputJson.set(idx, `${toolInputJson.get(idx) ?? ''}${delta.partial_json}`);
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        block.thinking = `${String(block.thinking ?? '')}${delta.thinking}`;
      } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
        block.signature = `${String(block.signature ?? '')}${delta.signature}`;
      }
    } else if (evt.type === 'content_block_stop') {
      const idx = typeof evt.index === 'number' ? evt.index : -1;
      if (idx >= 0 && toolInputJson.has(idx) && blocks[idx]?.type === 'tool_use') {
        const rawJson = toolInputJson.get(idx) ?? '';
        try {
          const parsed: unknown = JSON.parse(rawJson || '{}');
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            blocks[idx]!.input = parsed;
          }
        } catch {
          blocks[idx]!.input = {};
        }
      }
    } else if (evt.type === 'message_delta') {
      const delta = evt.delta as { stop_reason?: string } | undefined;
      if (typeof delta?.stop_reason === 'string') stopReason = delta.stop_reason;
      if (evt.usage && typeof evt.usage === 'object') {
        usage = { ...usage, ...(evt.usage as Record<string, unknown>) };
      }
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

  if (streamError && blocks.length === 0) {
    return { ok: false, status: 502, message: streamError };
  }
  return {
    ok: true,
    data: toRoundData({
      content: blocks.filter(Boolean),
      ...(stopReason ? { stop_reason: stopReason } : {}),
      ...(Object.keys(usage).length > 0 ? { usage } : {}),
    }),
  };
}

export async function callAnthropicRound(opts: {
  fetchImpl?: typeof fetch;
  anthropicApiKey?: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  systemInstruction: string;
  /** Optional per-user semi-static system block cached at 5m separately from 1h static rules. */
  semiStaticSystemInstruction?: string;
  contents: GeminiContent[];
  tools?: Array<Record<string, unknown>>;
  maxOutputTokens?: number;
  promptCacheTtl?: '5m' | '1h' | '30m' | '12h';
  cacheControlOff?: boolean;
  onTextDelta?: (delta: string) => void;
  signal: AbortSignal;
}): Promise<AnthropicRoundResult> {
  if (!opts.anthropicApiKey) return { ok: false, status: 503, message: 'ANTHROPIC_API_KEY is not set' };
  const staticTtl: '5m' | '1h' = opts.promptCacheTtl === '1h' || opts.promptCacheTtl === '12h' ? '1h' : '5m';
  const tools = toAnthropicTools(opts.tools, { cacheControlOff: opts.cacheControlOff, staticTtl });
  const messages = toAnthropicMessages(opts.contents, { cacheControlOff: opts.cacheControlOff });
  const semiStatic = opts.semiStaticSystemInstruction?.trim();
  const systemBlocks: Block[] = [
    {
      type: 'text',
      text: opts.systemInstruction,
      ...(!opts.cacheControlOff ? { cache_control: staticTtl === '1h' ? CACHE_1H : CACHE_5M } : {}),
    },
    ...(semiStatic
      ? [
          {
            type: 'text',
            text: semiStatic,
            ...(!opts.cacheControlOff ? { cache_control: CACHE_5M } : {}),
          },
        ]
      : []),
  ];

  const useThinking = opts.thinkingLevel === 'low' || opts.thinkingLevel === 'medium' || opts.thinkingLevel === 'high';
  let streamed = false;

  try {
    const doFetch = (url: RequestInfo | URL, init?: RequestInit) =>
      opts.fetchImpl && opts.fetchImpl !== globalThis.fetch ? opts.fetchImpl(url, init) : globalThis.fetch(url, init);
    const res = await doFetch(MESSAGES_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': opts.anthropicApiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: opts.model,
        max_tokens: opts.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
        system: systemBlocks,
        messages,
        ...(tools.length > 0 ? { tools } : {}),
        ...(useThinking
          ? {
              thinking: { type: 'adaptive' },
              output_config: { effort: opts.thinkingLevel },
            }
          : {}),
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
        // Keep raw text.
      }
      return { ok: false, status: res.status === 401 || res.status === 403 ? 503 : res.status, message };
    }

    if (opts.onTextDelta && res.body && (res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const onTextDelta = opts.onTextDelta;
      const result = await readStream(res.body, (delta) => {
        streamed = true;
        onTextDelta(delta);
      });
      if (!result.ok && streamed) throw new Error(result.message);
      return result;
    }

    const data = toRoundData((await res.json()) as Block);
    const parts = data.candidates[0]!.content.parts;
    if (opts.onTextDelta && !parts.some((p) => p.functionCall)) {
      const text = parts
        .filter((p) => p.thought !== true && typeof p.text === 'string')
        .map((p) => p.text ?? '')
        .join('');
      if (text) opts.onTextDelta(text);
    }
    return { ok: true, data };
  } catch (err) {
    if (opts.signal.aborted || streamed) throw err;
    return { ok: false, status: 502, message: err instanceof Error ? err.message : String(err) };
  }
}

/** Strips Anthropic-specific fields when falling back to Gemini or OpenAI mid-turn. */
export function withoutAnthropicParts(contents: GeminiContent[]): GeminiContent[] {
  if (!contents.some((c) => c.parts.some(sourceBlock))) return contents;
  return contents
    .map((c) => ({
      role: c.role,
      parts: c.parts.flatMap((part): GeminiContentPart[] => {
        if (!sourceBlock(part)) return [part];
        const { anthropicBlock: _block, ...rest } = part;
        if (rest.thought) return [];
        return [rest.functionCall ? { ...rest, thoughtSignature: 'skip_thought_signature_validator' } : rest];
      }),
    }))
    .filter((c) => c.parts.length > 0);
}
