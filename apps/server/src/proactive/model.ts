/**
 * Model adapter factory for Eevee's proactive watcher.
 *
 * Isolates provider details behind `ProactiveModelAdapter` so the upcoming
 * multi-provider layer can plug in cleanly without changing watcher logic.
 * Defaults to `gemini-helium` (`low` effort for planning/triage, `medium` for
 * verification & drafting) with zero dependency on legacy Flash models.
 */

import { LIVE_INTERACTIONS_API_BASE } from '@eevee/shared';
import type { Env } from '../env.js';
import { DEFAULT_EDGE_CHAT_MODEL } from '../imessage/constants.js';
import {
  resolveEdgeGeminiModel,
  runEdgeChatTurn,
  runEdgeWebSearch,
  toGeminiRestSchema,
  type ThinkingLevel,
} from '../imessage/edge-chat.js';
import { resolveOpenAiApiKey, resolveVoiceKey } from '../live/interactions.js';
import { userChatGptAccessToken } from '../openai/chatgpt-auth.js';
import { DEFAULT_CHATGPT_MODEL, runChatGptResponsesTurn } from '../openai/responses-chat.js';
import type { AccountSettings } from '../settings.js';
import type { ProactiveEffort, ProactiveModelAdapter } from './types.js';

function parseJsonLoose<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(unwrapped) as T;
  } catch {
    return null;
  }
}

function supportsThinking(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.includes('helium') || lower.includes('gemini-3') || lower.includes('gemini-2.5');
}

export class GeminiProactiveAdapter implements ProactiveModelAdapter {
  readonly id: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { apiKey: string; model?: string; fetchImpl?: typeof fetch }) {
    const resolved = resolveEdgeGeminiModel(
      opts.model?.trim() || DEFAULT_EDGE_CHAT_MODEL,
      DEFAULT_EDGE_CHAT_MODEL,
    );
    this.model = resolved.model;
    this.id = `google:${this.model}`;
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl;
  }

  async generateJson<T>(input: {
    systemInstruction: string;
    prompt: string;
    effort: ProactiveEffort;
    maxOutputTokens?: number;
    temperature?: number;
  }): Promise<T | null> {
    const doFetch = this.fetchImpl ?? globalThis.fetch;
    const generationConfig: Record<string, unknown> = {
      responseMimeType: 'application/json',
      temperature: input.temperature ?? 0.1,
      maxOutputTokens: input.maxOutputTokens ?? 1200,
    };
    if (supportsThinking(this.model)) {
      generationConfig.thinkingConfig = { thinkingLevel: input.effort };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await doFetch(
        `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(this.model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': this.apiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: input.systemInstruction }] },
            contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
            generationConfig,
          }),
          signal: controller.signal,
        },
      );
      if (!res.ok) return null;
      const payload = (await res.json().catch(() => null)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      } | null;
      const parts = payload?.candidates?.[0]?.content?.parts ?? [];
      const text = parts
        .filter((p) => p.thought !== true && typeof p.text === 'string')
        .map((p) => p.text ?? '')
        .join('');
      return parseJsonLoose<T>(text);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async webSearch(query: string): Promise<Record<string, unknown>> {
    return runEdgeWebSearch(this.apiKey, query, {
      model: this.model,
      thinkingLevel: 'low',
      fallbackModel: this.model,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  async runWithTools(input: {
    systemInstruction: string;
    prompt: string;
    tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
    executeTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    effort: ProactiveEffort;
    maxRounds?: number;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    text: string;
    suppressed: boolean;
    toolCallsUsed: number;
    error?: string;
  }> {
    const thinkingLevel: ThinkingLevel = input.effort === 'medium' ? 'medium' : 'low';
    const result = await runEdgeChatTurn({
      apiKey: this.apiKey,
      model: this.model,
      fallbackModel: this.model,
      thinkingLevel,
      systemInstruction: input.systemInstruction,
      contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
      functionDeclarations: input.tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: toGeminiRestSchema(t.parameters),
      })),
      executeTool: input.executeTool,
      maxRounds: input.maxRounds ?? 4,
      timeoutMs: input.timeoutMs ?? 30_000,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });

    return {
      ok: result.ok,
      text: result.reply,
      suppressed: result.suppressed,
      toolCallsUsed: result.toolCallsUsed,
      ...(result.error ? { error: result.error } : {}),
    };
  }
}

export class ChatGptProactiveAdapter implements ProactiveModelAdapter {
  readonly id: string;
  private readonly model: string;
  private readonly accessToken: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: {
    accessToken: string;
    authKind?: 'sub' | 'api';
    model?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.model = opts.model?.trim() || DEFAULT_CHATGPT_MODEL;
    this.id = `openai-${opts.authKind ?? 'sub'}:${this.model}`;
    this.accessToken = opts.accessToken;
    this.fetchImpl = opts.fetchImpl;
  }

  async generateJson<T>(input: {
    systemInstruction: string;
    prompt: string;
    effort: ProactiveEffort;
    maxOutputTokens?: number;
    temperature?: number;
  }): Promise<T | null> {
    const res = await runChatGptResponsesTurn({
      accessToken: this.accessToken,
      model: this.model,
      thinkingLevel: input.effort === 'medium' ? 'medium' : 'low',
      systemInstruction: `${input.systemInstruction}\n\nRespond ONLY with valid JSON.`,
      contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
      functionDeclarations: [],
      executeTool: async () => ({ error: 'Tools are disabled during JSON planning/triage.' }),
      maxRounds: 1,
      timeoutMs: 25_000,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
    if (!res.ok) return null;
    return parseJsonLoose<T>(res.reply);
  }

  async webSearch(query: string): Promise<Record<string, unknown>> {
    const res = await runChatGptResponsesTurn({
      accessToken: this.accessToken,
      model: this.model,
      thinkingLevel: 'low',
      systemInstruction:
        'Search the live web and return a concise factual summary with any exact prices, dates, statuses, and source URLs you found.',
      contents: [{ role: 'user', parts: [{ text: query }] }],
      functionDeclarations: [
        {
          name: 'web_search',
          description: 'Search the live web.',
          parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        },
      ],
      executeTool: async () => ({}),
      maxRounds: 2,
      timeoutMs: 25_000,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
    if (!res.ok) return { error: res.error ?? 'Web search failed.' };
    return {
      query,
      summary: res.reply,
      ...(res.searchQueries.length > 0 ? { searchQueries: res.searchQueries } : {}),
    };
  }

  async runWithTools(input: {
    systemInstruction: string;
    prompt: string;
    tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
    executeTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    effort: ProactiveEffort;
    maxRounds?: number;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    text: string;
    suppressed: boolean;
    toolCallsUsed: number;
    error?: string;
  }> {
    const result = await runChatGptResponsesTurn({
      accessToken: this.accessToken,
      model: this.model,
      thinkingLevel: input.effort === 'medium' ? 'medium' : 'low',
      systemInstruction: input.systemInstruction,
      contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
      functionDeclarations: input.tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: toGeminiRestSchema(t.parameters),
      })),
      executeTool: input.executeTool,
      maxRounds: input.maxRounds ?? 4,
      timeoutMs: input.timeoutMs ?? 30_000,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });

    return {
      ok: result.ok,
      text: result.reply,
      suppressed: result.suppressed,
      toolCallsUsed: result.toolCallsUsed,
      ...(result.error ? { error: result.error } : {}),
    };
  }
}

export { ChatGptProactiveAdapter as OpenAiResponsesProactiveAdapter };

/**
 * Resolves the active proactive model adapter for a user based on `chatEngine`:
 * supports ChatGPT subscription (`openai-sub:*`), Gemini (`google:gemini-helium`),
 * and OpenAI API key (`openai-api:*`) behind one `ProactiveModelAdapter` contract.
 * (Claude Code OAuth stays strictly for unmodified `claude -p` sandbox tasks.)
 */
export async function resolveProactiveModelAdapter(
  env: Env,
  userId: string,
  opts?: {
    settings?: Pick<AccountSettings, 'chatEngine' | 'chatgptModel'>;
    fetchImpl?: typeof fetch;
  },
): Promise<ProactiveModelAdapter | null> {
  const engine = opts?.settings?.chatEngine ?? 'auto';
  const fetchOpt = opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {};

  if (engine === 'chatgpt' || engine === 'auto') {
    const accessToken = await userChatGptAccessToken(env, userId).catch(() => undefined);
    if (accessToken) {
      return new ChatGptProactiveAdapter({
        accessToken,
        authKind: 'sub',
        ...(opts?.settings?.chatgptModel ? { model: opts.settings.chatgptModel } : {}),
        ...fetchOpt,
      });
    }
    if (engine === 'chatgpt') {
      const openAiKey = await resolveOpenAiApiKey(env, userId).catch(() => undefined);
      if (openAiKey) {
        return new ChatGptProactiveAdapter({
          accessToken: openAiKey,
          authKind: 'api',
          ...(opts?.settings?.chatgptModel ? { model: opts.settings.chatgptModel } : {}),
          ...fetchOpt,
        });
      }
      return null;
    }
  }

  const geminiKey = await resolveVoiceKey(env, userId).catch(() => undefined);
  if (geminiKey) {
    const preferredModel = env.CHAT_MODEL?.trim() || DEFAULT_EDGE_CHAT_MODEL;
    return new GeminiProactiveAdapter({
      apiKey: geminiKey,
      model: preferredModel,
      ...fetchOpt,
    });
  }

  const openAiKey = await resolveOpenAiApiKey(env, userId).catch(() => undefined);
  if (openAiKey) {
    return new ChatGptProactiveAdapter({
      accessToken: openAiKey,
      authKind: 'api',
      ...(opts?.settings?.chatgptModel ? { model: opts.settings.chatgptModel } : {}),
      ...fetchOpt,
    });
  }

  return null;
}
