/**
 * ChatGPT subscription inference client using OpenAI's Responses API
 * (`POST https://api.openai.com/v1/responses` with `stream: true`, `store: false`).
 *
 * Designed as a drop-in subscription-backed peer to `runEdgeChatTurn` (Gemini):
 * - Zero API keys: authenticates with the user's Sign in with ChatGPT OAuth access token.
 * - Multi-round parallel tool calling (Memory, Cloud MCP, delegate_task, confirmations).
 * - Native OpenAI `web_search` tool when `web_search` is declared.
 * - Multimodal image attachments (`inlineData` -> `input_image` data URL).
 * - Reasoning effort (`low` | `medium` | `high`) mapped from Eevee's chat mode.
 */

import { stripChatMarkdown } from '@eevee/shared';
import { isNoReplySentinel } from '../chat/constants.js';
import type { LlmFeature, LlmUsageMetrics } from '../telemetry/llm-usage.js';
import type {
  EdgeChatTurnResult,
  GeminiContent,
  GeminiFunctionDeclaration,
  ThinkingLevel,
} from '../chat/edge-chat.js';
import { OPENAI_API_BASE } from './chatgpt-auth.js';

export const DEFAULT_CHATGPT_MODEL = 'gpt-5.4';
/** Ultra-low-cost OpenAI utility model ($0.10/1M in, $0.01/1M cached, $0.50/1M out) for background JSON & summaries. */
export const LIGHT_OPENAI_UTILITY_MODEL = 'gpt-6-luna';
const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_TIMEOUT_MS = 60_000;

export interface ChatGptResponsesTurnInput {
  accessToken: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  systemInstruction: string;
  contents: GeminiContent[];
  functionDeclarations: GeminiFunctionDeclaration[];
  executeTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  maxRounds?: number;
  timeoutMs?: number;
  onBeforeRound?: () => Promise<void> | void;
  /** Optional incremental text delta callback for real-time SSE streaming. */
  onTextDelta?: (delta: string) => void;
  fetchImpl?: typeof fetch;
}

export interface ChatGptResponsesTurnResult extends EdgeChatTurnResult {
  searchQueries: string[];
}

interface ResponsesFunctionCallItem {
  type: 'function_call';
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
}

interface ParsedSseResponse {
  text: string;
  functionCalls: ResponsesFunctionCallItem[];
  searchQueries: string[];
  error?: string;
}

function toResponsesInput(contents: GeminiContent[]): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const turn of contents) {
    const role = turn.role === 'model' ? 'assistant' : 'user';
    const contentParts: Array<Record<string, unknown>> = [];
    for (const part of turn.parts) {
      if (typeof part.text === 'string' && part.text.trim()) {
        contentParts.push({
          type: role === 'assistant' ? 'output_text' : 'input_text',
          text: part.text,
        });
      } else if (part.inlineData?.mimeType && part.inlineData?.data && role === 'user') {
        contentParts.push({
          type: 'input_image',
          image_url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
        });
      }
    }
    if (contentParts.length === 0) continue;
    items.push({
      type: 'message',
      role,
      content: contentParts,
    });
  }
  return items;
}

function toResponsesTools(declarations: GeminiFunctionDeclaration[]): Array<Record<string, unknown>> {
  const tools: Array<Record<string, unknown>> = [];
  let addedWebSearch = false;
  for (const decl of declarations) {
    if (decl.name === 'web_search') {
      if (!addedWebSearch) {
        tools.push({ type: 'web_search' });
        addedWebSearch = true;
      }
      continue;
    }
    tools.push({
      type: 'function',
      name: decl.name,
      description: decl.description || decl.name,
      parameters: decl.parameters ?? { type: 'object', properties: {} },
      strict: false,
    });
  }
  return tools;
}

function applyResponsesSseLine(
  line: string,
  state: {
    deltaText: string;
    fallbackText: string;
    callsById: Map<string, ResponsesFunctionCallItem>;
    searchQueries: string[];
    error?: string;
  },
  onTextDelta?: (delta: string) => void,
): void {
  if (!line.startsWith('data:')) return;
  const data = line.slice(5).trim();
  if (!data || data === '[DONE]') return;

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return;
  }

  const type = typeof event.type === 'string' ? event.type : '';

  if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
    state.deltaText += event.delta;
    if (onTextDelta && event.delta.length > 0 && state.callsById.size === 0) {
      onTextDelta(event.delta);
    }
    return;
  }

  if (type === 'response.output_item.done' && event.item && typeof event.item === 'object') {
    const item = event.item as Record<string, unknown>;
    if (item.type === 'function_call') {
      const callId = typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : '';
      const name = typeof item.name === 'string' ? item.name : '';
      const args = typeof item.arguments === 'string' ? item.arguments : '{}';
      if (callId && name) {
        state.callsById.set(callId, {
          type: 'function_call',
          ...(typeof item.id === 'string' ? { id: item.id } : {}),
          call_id: callId,
          name,
          arguments: args,
        });
      }
    } else if (item.type === 'web_search_call' && item.action && typeof item.action === 'object') {
      const query = (item.action as Record<string, unknown>).query;
      if (typeof query === 'string' && query.trim() && !state.searchQueries.includes(query.trim())) {
        state.searchQueries.push(query.trim());
      }
    }
    return;
  }

  if (type === 'response.completed' && event.response && typeof event.response === 'object') {
    const resp = event.response as Record<string, unknown>;
    const output = Array.isArray(resp.output) ? resp.output : [];
    for (const rawItem of output) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'output_text') {
            const t = (part as Record<string, unknown>).text;
            if (typeof t === 'string') state.fallbackText += t;
          }
        }
      } else if (item.type === 'function_call') {
        const callId = typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : '';
        const name = typeof item.name === 'string' ? item.name : '';
        const args = typeof item.arguments === 'string' ? item.arguments : '{}';
        if (callId && name && !state.callsById.has(callId)) {
          state.callsById.set(callId, {
            type: 'function_call',
            ...(typeof item.id === 'string' ? { id: item.id } : {}),
            call_id: callId,
            name,
            arguments: args,
          });
        }
      } else if (item.type === 'web_search_call' && item.action && typeof item.action === 'object') {
        const query = (item.action as Record<string, unknown>).query;
        if (typeof query === 'string' && query.trim() && !state.searchQueries.includes(query.trim())) {
          state.searchQueries.push(query.trim());
        }
      }
    }
    return;
  }

  if (type === 'response.failed' || type === 'error') {
    const errObj = (event.response as Record<string, unknown> | undefined)?.error ?? event.error;
    if (errObj && typeof errObj === 'object' && typeof (errObj as Record<string, unknown>).message === 'string') {
      state.error = (errObj as Record<string, unknown>).message as string;
    } else if (typeof event.message === 'string') {
      state.error = event.message;
    } else {
      state.error = 'ChatGPT response failed.';
    }
  }
}

export function parseResponsesSseStream(rawSse: string): ParsedSseResponse {
  const state = {
    deltaText: '',
    fallbackText: '',
    callsById: new Map<string, ResponsesFunctionCallItem>(),
    searchQueries: [] as string[],
    error: undefined as string | undefined,
  };

  for (const line of rawSse.split(/\r?\n/)) {
    applyResponsesSseLine(line, state);
  }

  return {
    text: state.deltaText || state.fallbackText,
    functionCalls: [...state.callsById.values()],
    searchQueries: state.searchQueries,
    ...(state.error ? { error: state.error } : {}),
  };
}

async function callResponsesEndpoint(
  accessToken: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  onTextDelta?: (delta: string) => void,
): Promise<ParsedSseResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${OPENAI_API_BASE}/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const rawErr = await res.text().catch(() => '');
      let msg = `ChatGPT Responses API returned HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(rawErr) as { error?: { message?: string }; message?: string };
        msg = parsed.error?.message || parsed.message || msg;
      } catch {
        if (rawErr.trim()) msg = `${msg}: ${rawErr.slice(0, 240)}`;
      }
      return { text: '', functionCalls: [], searchQueries: [], error: msg };
    }

    if (onTextDelta && res.body) {
      const state = {
        deltaText: '',
        fallbackText: '',
        callsById: new Map<string, ResponsesFunctionCallItem>(),
        searchQueries: [] as string[],
        error: undefined as string | undefined,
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
          for (const line of lines) {
            applyResponsesSseLine(line, state, onTextDelta);
          }
        }
        buffer += decoder.decode();
        for (const line of buffer.replace(/\r\n/g, '\n').split('\n')) {
          applyResponsesSseLine(line, state, onTextDelta);
        }
      } finally {
        reader.releaseLock();
      }
      if (!state.deltaText && state.fallbackText && state.callsById.size === 0) {
        onTextDelta(state.fallbackText);
      }
      return {
        text: state.deltaText || state.fallbackText,
        functionCalls: [...state.callsById.values()],
        searchQueries: state.searchQueries,
        ...(state.error ? { error: state.error } : {}),
      };
    }

    const rawSse = await res.text();
    const parsed = parseResponsesSseStream(rawSse);
    if (onTextDelta && parsed.text && parsed.functionCalls.length === 0) {
      onTextDelta(parsed.text);
    }
    return parsed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { text: '', functionCalls: [], searchQueries: [], error: message };
  } finally {
    clearTimeout(timer);
  }
}

export async function runChatGptResponsesTurn(
  input: ChatGptResponsesTurnInput,
): Promise<ChatGptResponsesTurnResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const model = input.model?.trim() || DEFAULT_CHATGPT_MODEL;
  const maxRounds = Math.max(1, Math.min(input.maxRounds ?? DEFAULT_MAX_ROUNDS, 16));
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const conversationInput = toResponsesInput(input.contents);
  const tools = toResponsesTools(input.functionDeclarations);
  const allSearchQueries: string[] = [];
  let roundsUsed = 0;
  let toolCallsUsed = 0;

  for (let round = 0; round < maxRounds; round += 1) {
    roundsUsed += 1;
    if (input.onBeforeRound) await input.onBeforeRound();

    const requestBody: Record<string, unknown> = {
      model,
      instructions: input.systemInstruction,
      input: conversationInput,
      stream: true,
      store: false,
      ...(tools.length > 0 ? { tools } : {}),
      ...(input.thinkingLevel ? { reasoning: { effort: input.thinkingLevel } } : {}),
    };

    const parsed = await callResponsesEndpoint(
      input.accessToken,
      requestBody,
      timeoutMs,
      fetchImpl,
      input.onTextDelta,
    );
    for (const q of parsed.searchQueries) {
      if (!allSearchQueries.includes(q)) allSearchQueries.push(q);
    }

    if (parsed.error) {
      return {
        ok: false,
        reply: '',
        suppressed: false,
        roundsUsed,
        toolCallsUsed,
        modelUsed: model,
        searchQueries: allSearchQueries,
        error: parsed.error,
      };
    }

    if (parsed.functionCalls.length === 0) {
      const rawReply = parsed.text.trim();
      if (isNoReplySentinel(rawReply)) {
        return {
          ok: true,
          reply: '',
          suppressed: true,
          roundsUsed,
          toolCallsUsed,
          modelUsed: model,
          searchQueries: allSearchQueries,
        };
      }
      return {
        ok: true,
        reply: stripChatMarkdown(rawReply, { preserveLinks: true }),
        suppressed: false,
        roundsUsed,
        toolCallsUsed,
        modelUsed: model,
        searchQueries: allSearchQueries,
      };
    }

    // Append function_call items to conversationInput, then execute tools in parallel.
    for (const call of parsed.functionCalls) {
      conversationInput.push({
        type: 'function_call',
        call_id: call.call_id,
        name: call.name,
        arguments: call.arguments,
      });
    }

    const outputs = await Promise.all(
      parsed.functionCalls.map(async (call) => {
        toolCallsUsed += 1;
        let args: Record<string, unknown> = {};
        try {
          const parsedArgs = JSON.parse(call.arguments || '{}') as unknown;
          if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
            args = parsedArgs as Record<string, unknown>;
          }
        } catch {
          args = {};
        }
        try {
          const result = await input.executeTool(call.name, args);
          return {
            type: 'function_call_output',
            call_id: call.call_id,
            output: JSON.stringify(result),
          };
        } catch (err) {
          return {
            type: 'function_call_output',
            call_id: call.call_id,
            output: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
          };
        }
      }),
    );

    conversationInput.push(...outputs);
  }

  return {
    ok: false,
    reply: '',
    suppressed: false,
    roundsUsed,
    toolCallsUsed,
    modelUsed: model,
    searchQueries: allSearchQueries,
    error: 'Reached maximum tool-calling rounds without a final response.',
  };
}

/**
 * Single-turn completion over Sign in with ChatGPT (`POST /v1/responses`, `stream: true`, `store: false`)
 * used for memory consolidation and task completion synthesis with zero API keys.
 */
export async function runChatGptTextCompletion(input: {
  accessToken: string;
  model?: string;
  systemInstruction: string;
  prompt: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const parsed = await callResponsesEndpoint(
    input.accessToken,
    {
      model: input.model?.trim() || DEFAULT_CHATGPT_MODEL,
      instructions: input.systemInstruction,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: input.prompt }],
        },
      ],
      stream: true,
      store: false,
    },
    input.timeoutMs ?? 25_000,
    input.fetchImpl ?? fetch,
  );
  if (parsed.error) {
    throw new Error(parsed.error);
  }
  return parsed.text.trim();
}

/**
 * Lightweight non-streaming OpenAI Responses call (defaults to `gpt-6-luna` at $0.10/$0.50 per 1M,
 * `reasoning.effort: 'none'`, explicit caching with no breakpoints so one-shot prompts stay at 1.0x).
 * Returns `null` on HTTP error/timeout so callers fall back cleanly to Gemini.
 */
export async function runOpenAiLunaCompletion(input: {
  apiKey: string;
  systemInstruction: string;
  prompt: string;
  model?: string;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium';
  maxOutputTokens?: number;
  jsonMode?: boolean;
  feature: LlmFeature;
  userId?: string;
  onUsage?: (usage: LlmUsageMetrics) => void;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const apiKey = input.apiKey.trim();
  if (!apiKey) return null;
  const model = input.model?.trim() || LIGHT_OPENAI_UTILITY_MODEL;
  const doFetch = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 12_000);
  const startedAt = Date.now();
  try {
    const res = await doFetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        reasoning: { effort: input.reasoningEffort ?? 'none' },
        instructions: input.systemInstruction,
        input: input.prompt,
        max_output_tokens: input.maxOutputTokens ?? 600,
        // Opt out of 1.25x implicit cache writes on one-shot prompts that won't be reused.
        prompt_cache_options: { mode: 'explicit' },
        store: false,
        ...(input.jsonMode ? { text: { format: { type: 'json_object' } } } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as {
      output?: Array<{ content?: Array<{ type?: string; text?: string }> }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
        output_tokens_details?: { reasoning_tokens?: number };
      };
      incomplete_details?: { reason?: string } | null;
    } | null;
    if (!payload || payload.incomplete_details?.reason === 'max_output_tokens') return null;

    const inputTokens = Math.max(0, Math.trunc(payload.usage?.input_tokens ?? 0));
    const cachedInputTokens = Math.min(inputTokens, Math.max(0, Math.trunc(payload.usage?.input_tokens_details?.cached_tokens ?? 0)));
    const cacheWriteTokens = Math.min(
      inputTokens - cachedInputTokens,
      Math.max(0, Math.trunc(payload.usage?.input_tokens_details?.cache_write_tokens ?? 0)),
    );
    const outputTokens = Math.max(0, Math.trunc(payload.usage?.output_tokens ?? 0));
    const thoughtTokens = Math.max(0, Math.trunc(payload.usage?.output_tokens_details?.reasoning_tokens ?? 0));
    if (inputTokens > 0 || outputTokens > 0) {
      const { estimateLlmCostUsd, logLlmUsage } = await import('../telemetry/llm-usage.js');
      const usageMetrics: LlmUsageMetrics = {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        thoughtTokens,
        totalTokens: inputTokens + outputTokens,
        estimatedCostUsd: estimateLlmCostUsd(model, {
          inputTokens,
          cachedInputTokens,
          cacheWriteTokens,
          outputTokens,
        }),
      };
      input.onUsage?.(usageMetrics);
      logLlmUsage({
        feature: input.feature,
        model,
        ...(input.userId ? { userId: input.userId } : {}),
        usage: usageMetrics,
        latencyMs: Date.now() - startedAt,
      });
    }

    const text = (payload.output ?? [])
      .flatMap((o) => o.content ?? [])
      .filter((c) => c.type === 'output_text' && typeof c.text === 'string')
      .map((c) => c.text ?? '')
      .join('')
      .trim();
    return text || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
