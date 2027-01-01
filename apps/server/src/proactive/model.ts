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
import {
  CACHE_CONTROL_OFF,
  isGemini4Model,
  LIGHT_CHAT_MODEL,
  LIGHT_UTILITY_MODEL,
  ROUTINE_TOOLS_CHAT_MODEL,
  STANDARD_CHAT_MODEL,
  standardAgentModel,
} from '../chat/constants.js';
import {
  resolveEdgeGeminiModel,
  runEdgeChatTurn,
  runEdgeWebSearch,
  toGeminiRestSchema,
  type ThinkingLevel,
} from '../chat/edge-chat.js';
import {
  addLlmUsage,
  emptyLlmUsage,
  extractGeminiUsage,
  logLlmUsage,
  type GeminiUsageMetadata,
  type LlmUsageMetrics,
} from '../telemetry/llm-usage.js';
import { runGeminiDecision, type DecisionQuestionSpec } from './decision-model.js';
import {
  DEFAULT_CHATGPT_MODEL,
  runChatGptResponsesTurn,
  runOpenAiLunaCompletion,
} from '../openai/responses-chat.js';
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

export const PROACTIVE_DECISION_NOTIFY_THRESHOLD = 0.6;

export class GeminiProactiveAdapter implements ProactiveModelAdapter {
  readonly id: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly openaiApiKey?: string;
  private readonly anthropicApiKey?: string;
  private readonly exaApiKey?: string;
  private readonly db?: D1Database;
  private readonly userId?: string;
  private readonly fetchImpl?: typeof fetch;
  private usage: LlmUsageMetrics = emptyLlmUsage();

  constructor(opts: {
    apiKey: string;
    openaiApiKey?: string;
    anthropicApiKey?: string;
    exaApiKey?: string;
    db?: D1Database;
    model?: string;
    userId?: string;
    fetchImpl?: typeof fetch;
  }) {
    const resolved = resolveEdgeGeminiModel(
      opts.model?.trim() || standardAgentModel(),
      standardAgentModel(),
    );
    this.model = resolved.model;
    this.id = `google:${this.model}`;
    this.apiKey = opts.apiKey;
    this.openaiApiKey = opts.openaiApiKey?.trim() || undefined;
    this.anthropicApiKey = opts.anthropicApiKey?.trim() || undefined;
    this.exaApiKey = opts.exaApiKey;
    this.db = opts.db;
    this.userId = opts.userId;
    this.fetchImpl = opts.fetchImpl;
  }

  getUsageSummary(): LlmUsageMetrics {
    return { ...this.usage };
  }

  async shouldNotify(input: {
    prompt: string;
    deltas?: ReadonlyArray<{ index: number; summary: string }>;
  }): Promise<{
    notify: boolean;
    probability: number;
    confidence?: number;
    keepDeltaIndices?: number[];
    deltas?: Array<{
      index: number;
      notify: boolean;
      probability: number;
      urgency?: 'critical' | 'timely' | 'fyi';
      category?: string;
    }>;
  } | null> {
    const questions: Record<string, DecisionQuestionSpec> = {
      worth_notifying: {
        type: 'noul',
        instructions:
          'Do any of these updates contain a genuinely urgent, time-sensitive, or actionable change worth interrupting the user right now (urgent personal message/email, schedule conflict, weather impacting an upcoming plan, expiring deadline/bill/cancel window, flight/delivery/CI issue, genuinely suspicious security alert from an unexpected location or unauthorized account change, or update tied to active user memory)?',
        criteria: {
          true_description:
            'Concrete, actionable, time-sensitive change or urgent message from a real person that has real consequences if missed soon (e.g. failed payment, imminent deadline within days, active disruption, direct human message, or a suspicious sign-in from an unexpected city/country or unauthorized password/email/2FA/account change).',
          false_description:
            'Newsletters, marketing, promotions, routine receipts with no issue, upcoming auto-renewals with no payment failure, automated reminders weeks before a deadline, trial-ending upsells, routine sign-in/new-IP/new-device/OTP notifications matching the user\'s current or home location/metro area or a service they were just discussing in recent chat, automated FYI notifications, spam, already-handled items, or normal chatter the user can safely ignore.',
        },
      },
    };

    const deltas = input.deltas?.slice(0, 24) ?? [];
    for (const d of deltas) {
      const label = d.summary.slice(0, 140);
      questions[`delta_${d.index}`] = {
        type: 'noul',
        instructions: `Is update #${d.index + 1} (${label}) genuinely urgent, time-sensitive, or actionable enough to interrupt the user right now?`,
        criteria: {
          true_description:
            'Needs attention soon with real consequence: urgent message from a real person, failed payment/charge, imminent deadline within days, schedule conflict, travel/delivery/CI issue, or suspicious security alert (unexpected city/country, unauthorized password/email/2FA change, or account compromise).',
          false_description:
            'Routine vendor notice, routine login/new-IP/new-device/verification-code alert matching the user\'s location/metro area or recent chat activity, upcoming auto-renewal with no failure, reminder weeks away, trial/upgrade nag, newsletter, promo, routine receipt, or spam.',
        },
      };
      questions[`delta_${d.index}_urgency`] = {
        type: 'choice',
        instructions: `Urgency of update #${d.index + 1}:`,
        criteria: {
          critical:
            'Imminent loss/risk, <24h cancel window, failed payment, outage, suspicious security alert (unexpected city/country or unauthorized password/2FA/account change), missed flight/deadline, customs hold.',
          timely: 'Concrete issue requiring action within the next few days or an urgent message from a real person.',
          fyi: 'Low urgency, routine notice, routine login/new-IP/new-device/OTP alert from the user\'s own city/metro area or for a service just discussed in chat, upcoming auto-renewal with no payment failure, reminder weeks away, trial upsell, promo, or safe to ignore.',
        },
      };
      questions[`delta_${d.index}_category`] = {
        type: 'choice',
        instructions: `Category of update #${d.index + 1}:`,
        criteria: {
          travel: 'flight, hotel, trip',
          calendar: 'meeting, event, schedule',
          email: 'personal message or email',
          weather: 'weather or forecast',
          billing: 'bill, invoice, charge, refund',
          dev: 'PR, CI, deploy, outage',
          security: 'auth, login, security alert',
          other: 'package or other',
        },
      };
    }

    const res = await runGeminiDecision({
      apiKey: this.apiKey,
      ...(this.openaiApiKey ? { openaiApiKey: this.openaiApiKey } : {}),
      inputText: input.prompt,
      feature: 'proactive_gate',
      ...(this.userId ? { userId: this.userId } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      questions,
    });
    if (!res) return null;
    this.usage = addLlmUsage(this.usage, res.usage);
    const ans = res.answers.worth_notifying;
    if (!ans || typeof ans.noul !== 'number' || !Number.isFinite(ans.noul)) return null;

    let keepDeltaIndices: number[] | undefined;
    let deltaDecisions:
      | Array<{
          index: number;
          notify: boolean;
          probability: number;
          urgency?: 'critical' | 'timely' | 'fyi';
          category?: string;
        }>
      | undefined;
    if (deltas.length > 0) {
      deltaDecisions = deltas.map((d) => {
        const score = res.answers[`delta_${d.index}`]?.noul;
        const prob = typeof score === 'number' && Number.isFinite(score) ? score : 0;
        const rawUrgency = res.answers[`delta_${d.index}_urgency`]?.choice;
        const urgency: 'critical' | 'timely' | 'fyi' | undefined =
          rawUrgency === 'critical' || rawUrgency === 'timely' || rawUrgency === 'fyi' ? rawUrgency : undefined;
        const rawCat = res.answers[`delta_${d.index}_category`]?.choice;
        const category = typeof rawCat === 'string' && rawCat.trim() ? rawCat.trim() : undefined;
        return {
          index: d.index,
          notify: prob >= PROACTIVE_DECISION_NOTIFY_THRESHOLD && urgency !== 'fyi',
          probability: prob,
          ...(urgency ? { urgency } : {}),
          ...(category ? { category } : {}),
        };
      });
      keepDeltaIndices = deltaDecisions.filter((d) => d.notify).map((d) => d.index);
      const hasStructured = deltaDecisions.some((d) => d.urgency !== undefined || d.category !== undefined);
      if (!hasStructured) {
        deltaDecisions = undefined;
      }
    }

    const notify =
      deltaDecisions !== undefined
        ? (keepDeltaIndices?.length ?? 0) > 0
        : ans.noul >= PROACTIVE_DECISION_NOTIFY_THRESHOLD ||
          (keepDeltaIndices !== undefined && keepDeltaIndices.length > 0);

    return {
      notify,
      probability: ans.noul,
      ...(typeof ans.confidence === 'number' ? { confidence: ans.confidence } : {}),
      ...(keepDeltaIndices !== undefined ? { keepDeltaIndices } : {}),
      ...(deltaDecisions !== undefined ? { deltas: deltaDecisions } : {}),
    };
  }

  async generateJson<T>(input: Parameters<ProactiveModelAdapter['generateJson']>[0]): Promise<T | null> {
    // Prefer cheaper OpenAI models when configured (`gpt-6-luna` $0.10/$0.50 for titles/triage,
    // `gpt-6.1-terra` $1.00/$5.00 for source planning) with explicit cache opt-out and Gemini fallback.
    if (this.openaiApiKey) {
      const isPlan = input.feature === 'proactive_plan';
      const raw = await runOpenAiLunaCompletion({
        apiKey: this.openaiApiKey,
        model: isPlan ? STANDARD_CHAT_MODEL : LIGHT_CHAT_MODEL,
        reasoningEffort: isPlan ? 'low' : 'none',
        systemInstruction: input.systemInstruction,
        prompt: input.prompt,
        maxOutputTokens: input.maxOutputTokens ?? 1200,
        jsonMode: true,
        feature: input.feature,
        ...(this.userId ? { userId: this.userId } : {}),
        onUsage: (u) => {
          this.usage = addLlmUsage(this.usage, u);
        },
        timeoutMs: 20_000,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
      const parsed = raw ? parseJsonLoose<T>(raw) : null;
      if (parsed !== null) return parsed;
    }

    if (input.feature === 'proactive_plan') return this.generateJsonWith<T>(this.model, input);
    // An unusable light answer is retried once, so an update that matters is not lost to it.
    return (
      (await this.generateJsonWith<T>(LIGHT_UTILITY_MODEL, input)) ?? (await this.generateJsonWith<T>(this.model, input))
    );
  }

  private async generateJsonWith<T>(
    model: string,
    input: Parameters<ProactiveModelAdapter['generateJson']>[0],
  ): Promise<T | null> {
    const doFetch = this.fetchImpl ?? globalThis.fetch;
    const generationConfig: Record<string, unknown> = {
      responseMimeType: 'application/json',
      temperature: input.temperature ?? 0.1,
      maxOutputTokens: input.maxOutputTokens ?? 1200,
    };
    if (supportsThinking(model)) {
      const thinkingLevel: ThinkingLevel =
        model === LIGHT_UTILITY_MODEL && input.effort === 'low' ? 'minimal' : input.effort;
      generationConfig.thinkingConfig = { thinkingLevel };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    const startedAt = Date.now();
    try {
      const res = await doFetch(
        `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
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
            ...(isGemini4Model(model) ? { cacheControl: CACHE_CONTROL_OFF } : {}),
          }),
          signal: controller.signal,
        },
      );
      if (!res.ok) return null;
      const payload = (await res.json().catch(() => null)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        usageMetadata?: GeminiUsageMetadata;
      } | null;
      if (payload?.usageMetadata) {
        const u = extractGeminiUsage(payload.usageMetadata, model);
        this.usage = addLlmUsage(this.usage, u);
        logLlmUsage({
          feature: input.feature,
          model,
          usage: u,
          ...(this.userId ? { userId: this.userId } : {}),
          latencyMs: Date.now() - startedAt,
        });
      }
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
      model: LIGHT_UTILITY_MODEL,
      fallbackModel: this.model,
      ...(this.exaApiKey ? { exaApiKey: this.exaApiKey } : {}),
      ...(this.db ? { db: this.db } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  async judgeWatch(input: {
    watch: string;
    previous?: string | null;
    timeContext: string;
    evidence: string;
  }): Promise<{ happened: number; looked: number } | null> {
    const res = await runGeminiDecision({
      apiKey: this.apiKey,
      ...(this.openaiApiKey ? { openaiApiKey: this.openaiApiKey } : {}),
      inputText: [
        input.timeContext,
        `Tracked item:\n${input.watch}`,
        input.previous ? `Seen at the previous check: ${input.previous}` : '',
        `Results of this check:\n${input.evidence}`,
      ]
        .filter(Boolean)
        .join('\n\n'),
      feature: 'watch_gate',
      ...(this.userId ? { userId: this.userId } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      timeoutMs: 4_000,
      questions: {
        something_happened: {
          type: 'noul',
          instructions:
            'Do the results of this check show or hint that what the user is waiting for in the tracked item has now happened, or that something new came up they would need to act on?',
          criteria: {
            true_description:
              'A result points to it happening, even indirectly: from another sender or address, under another subject, in another language, or as a problem or change that affects it.',
            false_description:
              'Nothing about it yet, only unrelated items, or the same state as before: still waiting, still on its way, only a request or confirmation from earlier.',
          },
        },
        looked_there: {
          type: 'noul',
          instructions:
            'Did this check look in the place where news about the tracked item would show up, such as the inbox, page or calendar it names? Finding nothing there still counts as having looked.',
          criteria: {
            true_description: 'It searched or read the right source for this item and got a normal answer, even an empty one.',
            false_description: 'It read an unrelated source, searched for something else, or the source failed to answer.',
          },
        },
      },
    });
    if (!res) return null;
    this.usage = addLlmUsage(this.usage, res.usage);
    const happened = res.answers.something_happened?.noul;
    const looked = res.answers.looked_there?.noul;
    return typeof happened === 'number' && typeof looked === 'number' ? { happened, looked } : null;
  }

  async judgePulse(input: {
    window: 'morning' | 'evening';
    timeContext: string;
    evidence: string;
  }): Promise<{ worthNotifying: number; looked: number } | null> {
    const focus =
      input.window === 'morning'
        ? 'today has a schedule conflict, back-to-back crunch, urgent human message waiting, expiring deadline today, or weather disrupting a specific plan'
        : 'tomorrow has something needing prep tonight (early flight, early high-stakes meeting, conflict, deadline) or a genuinely urgent open loop from today';
    const res = await runGeminiDecision({
      apiKey: this.apiKey,
      ...(this.openaiApiKey ? { openaiApiKey: this.openaiApiKey } : {}),
      inputText: [input.timeContext, `Results gathered:\n${input.evidence}`].filter(Boolean).join('\n\n'),
      feature: 'proactive_gate',
      ...(this.userId ? { userId: this.userId } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      timeoutMs: 4_000,
      questions: {
        worth_notifying: {
          type: 'noul',
          instructions: `Based on these results, does it look like ${focus}?`,
          criteria: {
            true_description: 'Concrete conflict, urgent message, deadline, travel disruption, or early high-stakes item worth a quick heads-up.',
            false_description: 'Light or routine schedule, newsletters, promos, or nothing requiring early prep or interruption.',
          },
        },
        looked_there: {
          type: 'noul',
          instructions: 'Did this check inspect at least one real connected source (calendar, email, issues/tasks) and receive a usable result?',
          criteria: {
            true_description: 'Queried real user data and got a normal response, even if empty or light.',
            false_description: 'No source was queried or the source returned an error/auth failure.',
          },
        },
      },
    });
    if (!res) return null;
    this.usage = addLlmUsage(this.usage, res.usage);
    const worthNotifying = res.answers.worth_notifying?.noul;
    const looked = res.answers.looked_there?.noul;
    return typeof worthNotifying === 'number' && typeof looked === 'number' ? { worthNotifying, looked } : null;
  }

  async runWithTools(input: {
    systemInstruction: string;
    prompt: string;
    tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
    executeTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    effort: ProactiveEffort;
    maxRounds?: number;
    timeoutMs?: number;
    answerByMs?: number;
    light?: boolean;
  }): Promise<{
    ok: boolean;
    text: string;
    suppressed: boolean;
    toolCallsUsed: number;
    error?: string;
  }> {
    const thinkingLevel: ThinkingLevel = input.effort === 'medium' ? 'medium' : 'low';
    const startedAt = Date.now();
    const useAnthropic = Boolean(this.anthropicApiKey);
    const useOpenAi = Boolean(this.openaiApiKey);
    // Prefer Claude Haiku 5.5 ($0.10/$0.50, $0.01 cached) for routine read-only MCP verification
    // and watch checks when configured (10x cheaper than Terra $1/$5 and stronger at MCP tool use).
    const activeModel = useAnthropic
      ? ROUTINE_TOOLS_CHAT_MODEL
      : useOpenAi
        ? input.light
          ? LIGHT_CHAT_MODEL
          : STANDARD_CHAT_MODEL
        : input.light
          ? LIGHT_UTILITY_MODEL
          : this.model;
    const fallbackModel = useAnthropic
      ? useOpenAi
        ? input.light
          ? LIGHT_CHAT_MODEL
          : STANDARD_CHAT_MODEL
        : input.light
          ? LIGHT_UTILITY_MODEL
          : this.model
      : useOpenAi
        ? input.light
          ? LIGHT_UTILITY_MODEL
          : this.model
        : input.light
          ? this.model
          : LIGHT_UTILITY_MODEL;
    const result = await runEdgeChatTurn({
      apiKey: this.apiKey,
      ...(this.openaiApiKey ? { openaiApiKey: this.openaiApiKey } : {}),
      ...(this.anthropicApiKey ? { anthropicApiKey: this.anthropicApiKey } : {}),
      model: activeModel,
      fallbackModel,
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
      ...(this.userId && input.tools.length > 0 ? { promptCacheKey: `user:${this.userId}:proactive` } : {}),
      // Single-round / toolless proactive checks are never reused within cache TTL: opt out of 1.25x writes.
      ...(input.tools.length === 0 ? { cacheControlOff: true } : {}),
      ...(input.answerByMs !== undefined ? { answerByMs: input.answerByMs } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });

    if (result.usage) {
      this.usage = addLlmUsage(this.usage, result.usage);
      logLlmUsage({
        feature: input.light ? 'watch_check' : 'proactive_verify',
        model: result.modelUsed,
        usage: result.usage,
        ...(this.userId ? { userId: this.userId } : {}),
        latencyMs: Date.now() - startedAt,
        rounds: result.roundsUsed,
        toolCalls: result.toolCallsUsed,
      });
    }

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
 * Resolves the hosted proactive model adapter for Eevee SaaS.
 * Uses only the server's hosted `GEMINI_API_KEY` (no user API keys or ChatGPT chat OAuth).
 */
export async function resolveProactiveModelAdapter(
  env: Env,
  userId: string,
  opts?: {
    settings?: Pick<AccountSettings, 'chatEngine' | 'chatgptModel'>;
    fetchImpl?: typeof fetch;
  },
): Promise<ProactiveModelAdapter | null> {
  const fetchOpt = opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {};
  const geminiKey = env.GEMINI_API_KEY?.trim() || '';
  const openaiApiKey = env.OPENAI_API_KEY?.trim() || undefined;
  const anthropicApiKey = env.ANTHROPIC_API_KEY?.trim() || undefined;
  const exaApiKey = env.EXA_API_KEY?.trim() || undefined;
  if (geminiKey) {
    return new GeminiProactiveAdapter({
      apiKey: geminiKey,
      ...(openaiApiKey ? { openaiApiKey } : {}),
      ...(anthropicApiKey ? { anthropicApiKey } : {}),
      ...(exaApiKey ? { exaApiKey } : {}),
      ...(env.DB ? { db: env.DB } : {}),
      model: standardAgentModel(),
      userId,
      ...fetchOpt,
    });
  }
  return null;
}
