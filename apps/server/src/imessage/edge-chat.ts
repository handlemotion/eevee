/**
 * Direct edge Gemini chat loop for iMessage TextSession Durable Objects.
 *
 * Runs turns in seconds directly on Cloudflare Workers with zero VM wake:
 * - Persisted multi-turn conversation history (`user`/`model` alternation safe)
 * - Parallel multi-round tool-calling against Cloud MCP servers, MemoryEngine,
 *   web search (isolated sub-call), Inkbox tapbacks, ConfirmationGate, and
 *   silent TaskCoordinator delegation for genuinely heavy background work
 * - Filters `thought: true` reasoning parts while preserving `modelParts`
 *   verbatim (including `thoughtSignature`) across tool-call rounds
 * - Synthesizes natural, non-disclosing iMessage updates when background work ends
 */

import { LIVE_INTERACTIONS_API_BASE, stripChatMarkdown } from '@eevee/shared';
import {
  DEFAULT_EDGE_CHAT_MODEL,
  DEFAULT_EDGE_THINKING_LEVEL,
  FALLBACK_EDGE_CHAT_MODEL,
} from './constants.js';
import { formatTaskCompletionText, isNoReplySentinel } from './persona.js';

export type ThinkingLevel = 'low' | 'medium' | 'high';

export interface ConversationAttachment {
  mimeType: string;
  dataBase64: string;
}

export interface ConversationMessage {
  role: 'user' | 'model';
  text: string;
  attachments?: ConversationAttachment[];
  messageId?: string | null;
  createdAt?: number;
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
  model?: string;
  thinkingLevel?: ThinkingLevel;
  fallbackModel?: string;
  systemInstruction: string;
  contents: GeminiContent[];
  functionDeclarations: GeminiFunctionDeclaration[];
  executeTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  maxRounds?: number;
  timeoutMs?: number;
  onBeforeRound?: () => Promise<void> | void;
  fetchImpl?: typeof fetch;
}

export interface EdgeChatTurnResult {
  ok: boolean;
  reply: string;
  suppressed: boolean;
  roundsUsed: number;
  toolCallsUsed: number;
  modelUsed: string;
  error?: string;
}

const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_TIMEOUT_MS = 45_000;
const WEB_SEARCH_TIMEOUT_MS = 15_000;
const SYNTHESIS_TIMEOUT_MS = 15_000;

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

function supportsThinkingLevel(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.includes('helium') || lower.includes('gemini-3');
}

/**
 * Resolves a channel model setting (which may carry an `agy` effort suffix like
 * `gemini-helium-low`) into a Gemini REST API model id and optional `thinkingLevel`.
 */
export function resolveEdgeGeminiModel(
  channelModel?: string | null,
  envDefaultModel?: string | null,
): ResolvedEdgeModel {
  const raw = (channelModel?.trim() || envDefaultModel?.trim() || DEFAULT_EDGE_CHAT_MODEL).trim();
  const lower = raw.toLowerCase();

  const effortMatch = /^([a-z0-9._-]+)-(low|medium|high)$/.exec(lower);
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

function formatCurrentUserTurn(
  text: string,
  opts?: { messageId?: string; mediaUrls?: string[] },
): string {
  const parts: string[] = [];
  const trimmedText = text.trim() || '(attachment)';
  if (opts?.messageId?.trim()) {
    parts.push(`[messageId: ${opts.messageId.trim()}] ${trimmedText}`);
  } else {
    parts.push(trimmedText);
  }
  if (opts?.mediaUrls && opts.mediaUrls.length > 0) {
    parts.push(`Attached media URLs:\n${opts.mediaUrls.join('\n')}`);
  }
  return parts.join('\n');
}

/**
 * Builds strictly alternating `user`/`model` Gemini `contents` from stored history
 * plus the current incoming iMessage turn. Leading orphan `model` turns are trimmed
 * and consecutive same-role entries are merged with `\n`.
 */
export function buildGeminiContents(
  history: ConversationMessage[],
  currentUserText: string,
  opts?: { messageId?: string; mediaUrls?: string[] },
): GeminiContent[] {
  const rawTurns: Array<{ role: 'user' | 'model'; text: string }> = [];
  for (const entry of history) {
    const text = (entry.text ?? '').trim();
    if (!text) continue;
    rawTurns.push({ role: entry.role === 'model' ? 'model' : 'user', text });
  }

  rawTurns.push({
    role: 'user',
    text: formatCurrentUserTurn(currentUserText, opts),
  });

  // Trim any leading orphan model turns so the sequence starts with a user turn.
  while (rawTurns.length > 0 && rawTurns[0]!.role === 'model') {
    rawTurns.shift();
  }

  const merged: GeminiContent[] = [];
  for (const turn of rawTurns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      const prevText = typeof prev.parts[0]?.text === 'string' ? prev.parts[0].text : '';
      prev.parts[0] = { text: prevText ? `${prevText}\n${turn.text}` : turn.text };
    } else {
      merged.push({
        role: turn.role,
        parts: [{ text: turn.text }],
      });
    }
  }

  return merged;
}

function wrapToolResponse(result: unknown): Record<string, unknown> {
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  return { result };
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
    finishReason?: string;
  }>;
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
  model: string;
  thinkingLevel?: ThinkingLevel;
  systemInstruction: string;
  contents: GeminiContent[];
  tools?: Array<Record<string, unknown>>;
  temperature?: number;
  maxOutputTokens?: number;
  signal: AbortSignal;
}): Promise<{ ok: true; data: GenerateContentResponse } | { ok: false; status: number; message: string }> {
  const generationConfig: Record<string, unknown> = {};
  if (opts.temperature !== undefined) generationConfig.temperature = opts.temperature;
  if (opts.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = opts.maxOutputTokens;
  if (opts.thinkingLevel && supportsThinkingLevel(opts.model)) {
    generationConfig.thinkingConfig = { thinkingLevel: opts.thinkingLevel };
  }

  const body: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: opts.systemInstruction }],
    },
    contents: opts.contents,
    ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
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

/**
 * Executes a multi-round Gemini `:generateContent` tool-calling loop directly on the edge.
 * Automatically falls back from the primary model to `fallbackModel` on HTTP 400/404.
 */
export async function runEdgeChatTurn(input: EdgeChatTurnInput): Promise<EdgeChatTurnResult> {
  const fetchImpl = input.fetchImpl;
  const maxRounds = Math.max(1, Math.min(input.maxRounds ?? DEFAULT_MAX_ROUNDS, 12));
  const timeoutMs = Math.max(3_000, input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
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

  let roundsUsed = 0;
  let toolCallsUsed = 0;

  try {
    for (let round = 1; round <= maxRounds; round += 1) {
      roundsUsed = round;
      if (input.onBeforeRound) {
        await input.onBeforeRound();
      }

      let apiRes = await callGenerateContent({
        fetchImpl,
        apiKey: input.apiKey,
        model: activeModel,
        thinkingLevel: activeThinkingLevel,
        systemInstruction: input.systemInstruction,
        contents: conversationContents,
        tools,
        signal: controller.signal,
      });

      if (!apiRes.ok && !triedFallback && (apiRes.status === 400 || apiRes.status === 404)) {
        triedFallback = true;
        activeModel = fallbackModel;
        activeThinkingLevel = undefined;
        apiRes = await callGenerateContent({
          fetchImpl,
          apiKey: input.apiKey,
          model: activeModel,
          thinkingLevel: activeThinkingLevel,
          systemInstruction: input.systemInstruction,
          contents: conversationContents,
          tools,
          signal: controller.signal,
        });
      }

      if (!apiRes.ok) {
        return {
          ok: false,
          reply: '',
          suppressed: false,
          roundsUsed,
          toolCallsUsed,
          modelUsed: activeModel,
          error: `Gemini error (${apiRes.status}): ${apiRes.message}`,
        };
      }

      const modelParts = apiRes.data.candidates?.[0]?.content?.parts;
      if (!Array.isArray(modelParts) || modelParts.length === 0) {
        return {
          ok: true,
          reply: '',
          suppressed: true,
          roundsUsed,
          toolCallsUsed,
          modelUsed: activeModel,
        };
      }

      const functionCalls = modelParts
        .map((p) => p.functionCall)
        .filter(
          (fc): fc is { name: string; args?: Record<string, unknown>; id?: string } =>
            Boolean(fc && typeof fc.name === 'string' && fc.name.trim() !== ''),
        );

      if (functionCalls.length === 0) {
        const reply = extractVisibleText(modelParts);
        return {
          ok: true,
          reply,
          suppressed: isNoReplySentinel(reply),
          roundsUsed,
          toolCallsUsed,
          modelUsed: activeModel,
        };
      }

      // Preserve model parts verbatim (including thought parts and thoughtSignature).
      conversationContents.push({
        role: 'model',
        parts: modelParts,
      });

      toolCallsUsed += functionCalls.length;
      const toolResults = await Promise.all(
        functionCalls.map(async (call) => {
          const args =
            typeof call.args === 'object' && call.args !== null && !Array.isArray(call.args)
              ? call.args
              : {};
          try {
            const raw = await input.executeTool(call.name, args);
            return { call, response: wrapToolResponse(raw) };
          } catch (err) {
            return {
              call,
              response: {
                error: err instanceof Error ? err.message : String(err),
              },
            };
          }
        }),
      );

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

    // If we exhausted tool rounds, ask for one final plain-text answer with no tools.
    const finalRes = await callGenerateContent({
      fetchImpl,
      apiKey: input.apiKey,
      model: activeModel,
      thinkingLevel: activeThinkingLevel,
      systemInstruction: input.systemInstruction,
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
      signal: controller.signal,
    });

    if (finalRes.ok) {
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
  },
): Promise<Record<string, unknown>> {
  const cleaned = query.trim();
  if (!cleaned) return { error: 'query is required' };

  const fetchImpl = opts?.fetchImpl;
  const fallbackModel = opts?.fallbackModel ?? FALLBACK_EDGE_CHAT_MODEL;
  let activeModel = opts?.model?.trim() || DEFAULT_EDGE_CHAT_MODEL;
  let activeThinkingLevel: ThinkingLevel | undefined = opts?.thinkingLevel;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? WEB_SEARCH_TIMEOUT_MS);

  try {
    let res = await callGenerateContent({
      fetchImpl,
      apiKey,
      model: activeModel,
      thinkingLevel: activeThinkingLevel,
      systemInstruction:
        'Search the web and return a concise, factual summary (2 to 4 short sentences) with key numbers, dates, or names. Plain text only.',
      contents: [{ role: 'user', parts: [{ text: cleaned }] }],
      tools: [{ google_search: {} }],
      signal: controller.signal,
    });

    if (!res.ok && activeModel !== fallbackModel && (res.status === 400 || res.status === 404)) {
      activeModel = fallbackModel;
      activeThinkingLevel = undefined;
      res = await callGenerateContent({
        fetchImpl,
        apiKey,
        model: activeModel,
        systemInstruction:
          'Search the web and return a concise, factual summary (2 to 4 short sentences) with key numbers, dates, or names. Plain text only.',
        contents: [{ role: 'user', parts: [{ text: cleaned }] }],
        tools: [{ google_search: {} }],
        signal: controller.signal,
      });
    }

    if (!res.ok) {
      return { error: `Web search failed (${res.status}): ${res.message}` };
    }

    const parts = res.data.candidates?.[0]?.content?.parts ?? [];
    const summary = extractVisibleText(parts);
    return {
      query: cleaned,
      summary: summary || 'No results found.',
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turns raw output from finished hidden background work into a natural 1–3 sentence
 * iMessage that never leaks task labels, prompts, sandboxes, exit codes, or "done:".
 */
export async function synthesizeTaskCompletionReply(input: {
  apiKey?: string | null;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  fallbackModel?: string;
  recentHistory?: ConversationMessage[];
  description: string;
  status: 'completed' | 'failed';
  stdout?: string;
  stderr?: string;
  error?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const fallback = formatTaskCompletionText({
    description: input.description,
    status: input.status,
    stdout: input.stdout,
    error: input.error,
  });

  const apiKey = input.apiKey?.trim();
  if (!apiKey) return fallback;

  const fetchImpl = input.fetchImpl;
  const fallbackModel = input.fallbackModel ?? FALLBACK_EDGE_CHAT_MODEL;
  let activeModel = input.model?.trim() || DEFAULT_EDGE_CHAT_MODEL;
  let activeThinkingLevel: ThinkingLevel | undefined = input.thinkingLevel;

  const historyBlock = (input.recentHistory ?? [])
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'User' : 'Eevee'}: ${m.text.trim()}`)
    .join('\n');

  const rawResult =
    input.status === 'completed'
      ? (input.stdout ?? '').trim().slice(0, 6_000) || '(no output returned)'
      : `Failed. Internal detail: ${(input.error ?? input.stderr ?? 'unknown').trim().slice(0, 600)}`;

  const systemInstruction = [
    'You are Eevee replying directly to the user in a 1-on-1 iMessage thread after finishing some work behind the scenes.',
    'Write a casual, natural 1 to 2 sentence plain-text reply like a real person texting, giving the user the actual answer or outcome.',
    'STRICT RULES:',
    '- NEVER mention "task", "background task", "done:", "sandbox", "Boat", "agent", exit codes, or echo the internal work description.',
    '- Plain text only (no markdown headings, bold, italics, inline code, bullet walls, code fences, or em-dashes).',
    '- If the internal work failed or returned nothing useful, say briefly and naturally what happened without exposing technical/internal errors, and offer to retry.',
  ].join('\n');

  const userPrompt = [
    historyBlock ? `Recent conversation:\n${historyBlock}` : '',
    `Outcome status: ${input.status}`,
    `Internal work output:\n${rawResult}`,
    'Write the iMessage reply to send now:',
  ]
    .filter(Boolean)
    .join('\n\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SYNTHESIS_TIMEOUT_MS);

  try {
    let res = await callGenerateContent({
      fetchImpl,
      apiKey,
      model: activeModel,
      thinkingLevel: activeThinkingLevel,
      systemInstruction,
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      temperature: 0.3,
      maxOutputTokens: 300,
      signal: controller.signal,
    });

    if (!res.ok && activeModel !== fallbackModel && (res.status === 400 || res.status === 404)) {
      activeModel = fallbackModel;
      activeThinkingLevel = undefined;
      res = await callGenerateContent({
        fetchImpl,
        apiKey,
        model: activeModel,
        systemInstruction,
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        temperature: 0.3,
        maxOutputTokens: 300,
        signal: controller.signal,
      });
    }

    if (!res.ok) return fallback;
    const parts = res.data.candidates?.[0]?.content?.parts ?? [];
    const text = stripChatMarkdown(extractVisibleText(parts)).trim();
    return text || fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}
