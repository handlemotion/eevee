/**
 * Picks the cheapest model that can answer a chat turn well, using `gemini-decision-2`
 * ($0.10/1M input, $0 output, one ~120ms forward pass).
 *
 * - `simple`: clearly easy and harmless -> GPT-6 Luna. Its reply is checked by
 *   `isLightReplyGood` before the user sees it, and redone by the standard model if weak.
 * - `standard`: everything else -> GPT-6.1 Terra at low or medium thinking.
 * - `complex` -> Helium at medium or high thinking.
 *
 * Without an OpenAI key, simple turns run on 3.5 Flash-Lite and standard ones on `standardAgentModel()`.
 *
 * When unsure, a turn goes up a tier, never down. Explicit overrides (`mode`, a custom
 * `CHAT_MODEL`) are respected.
 */

import {
  DEFAULT_EDGE_CHAT_MODEL,
  LIGHT_CHAT_MODEL,
  LIGHT_UTILITY_MODEL,
  ROUTINE_TOOLS_CHAT_MODEL,
  STANDARD_CHAT_MODEL,
  standardAgentModel,
} from './constants.js';
import type { ThinkingLevel } from './edge-chat.js';
import { runGeminiDecision } from '../proactive/decision-model.js';

export type ChatRouteTier = 'simple' | 'standard' | 'complex';
export type ChatPrefetchKind = 'none' | 'web_fact' | 'web_live' | 'places' | 'travel_time';

export interface ChatTurnFastLane {
  /** Pure conversational/static-knowledge turn: run with zero tools and stream directly. */
  skipTools: boolean;
  /** Stream light reply directly without buffering for a sequential `isLightReplyGood` check. */
  streamDirectly: boolean;
  /** True when the turn likely needs personal memory, tasks, or MCP context from D1. */
  needsPersonalContext: boolean;
  /** True when the turn asks about local weather/temperature/rain. */
  needsWeather: boolean;
  /** High-confidence single-shot read-only lookup to pre-fetch into `[Current context]`. */
  prefetchKind: ChatPrefetchKind;
}

export interface ChatTurnRouteDecision {
  tier: ChatRouteTier;
  model: string;
  thinkingLevel: ThinkingLevel;
  source: 'decision_model' | 'explicit_mode' | 'env_override' | 'heuristic_fallback';
  confidence?: number;
  probabilities?: Record<string, number>;
  fastLane?: ChatTurnFastLane;
  /** True when Decision 2 predicts this message will likely delegate to a cloud browser/shell VM (enables speculative wake). */
  likelyNeedsCloudVm?: boolean;
}

const MAX_ROUTER_CONTEXT_CHARS = 1_800;

/** Tools a light turn may run. Asking for any other hands the turn to the standard model first. */
export const LIGHT_TURN_TOOLS: ReadonlySet<string> = new Set([
  'web_search',
  'attach_links',
  'set_timer',
  'list_timers',
  'cancel_timer',
  'find_places',
  'get_travel_time',
  'recall_memory',
  'lookup_person',
  'list_check_ins',
  'reply_to_message',
  'send_message',
  'tv_control',
  'set_clipboard',
]);

/**
 * The way out of a light turn. It is never run: it is not in `LIGHT_TURN_TOOLS`, so asking for it
 * hands the turn to the standard model, which has every tool.
 */
export const HAND_OVER_TOOL = {
  name: 'hand_over',
  description:
    "Call this right away, instead of replying, when the message needs anything your other tools cannot do: the user's email, calendar, files or connected apps, a reminder of any kind or anything at a clock time or date (set_timer only counts down a duration the user gave), background work, purchases, bookings, sending messages, saving facts, or careful reasoning. It is invisible to the user. Never tell the user you cannot do something: call this.",
  parameters: { type: 'object', properties: {} },
};

const LIGHT_MIN_CONFIDENCE = 0.7;
const LIGHT_MAX_DEEP = 0.3;
const LIGHT_MAX_CARE = 0.3;
const PURE_CHAT_MAX_TOOL_PROB = 0.12;
const PURE_CHAT_MAX_PERSONAL_PROB = 0.25;
const PREFETCH_MIN_CONFIDENCE = 0.82;
const ROUTINE_TOOLS_MIN_PROB = 0.75;
const ROUTINE_TOOLS_MAX_DEEP = 0.35;
const VALID_PREFETCH_KINDS = new Set<ChatPrefetchKind>(['none', 'web_fact', 'web_live', 'places', 'travel_time']);

export interface WarmRoute {
  model: string;
  thinkingLevel: ThinkingLevel;
  at: number;
}

/**
 * The model and thinking level each user's last full-size turn ran on. Switching either throws away
 * the cached prompt (tools, instructions, history), which costs more than the turn itself, so
 * follow-ups stay on it while the cache is likely warm. Mirrored in `TextSession` DO so it survives
 * Worker isolate switches.
 */
const warmRoutes = new Map<string, WarmRoute>();
export const WARM_ROUTE_TTL_MS = 5 * 60_000;
const MAX_WARM_ROUTES = 500;

export function rememberWarmRoute(userId: string, model: string, thinkingLevel: ThinkingLevel, now = Date.now()): void {
  const existing = warmRoutes.get(userId);
  if (existing && existing.at > now) return;
  warmRoutes.delete(userId);
  if (warmRoutes.size >= MAX_WARM_ROUTES) {
    const oldest = warmRoutes.keys().next().value;
    if (oldest !== undefined) warmRoutes.delete(oldest);
  }
  warmRoutes.set(userId, { model, thinkingLevel, at: now });
}

/** Only medium Helium is worth staying on: high thinking costs more than the cache saves. */
export function isWarmStandardRoute(warm: WarmRoute | null | undefined, now = Date.now()): warm is WarmRoute {
  if (!warm || typeof warm.at !== 'number' || now - warm.at > WARM_ROUTE_TTL_MS) return false;
  return warm.model === DEFAULT_EDGE_CHAT_MODEL && warm.thinkingLevel === 'medium';
}

function warmStandardRoute(userId: string | undefined, now: number): WarmRoute | null {
  const warm = userId ? warmRoutes.get(userId) : undefined;
  return isWarmStandardRoute(warm, now) ? warm : null;
}

function buildRouterInput(
  messages: ReadonlyArray<{ role: 'user' | 'model'; text: string; attachments?: unknown[] }>,
): string {
  // Include at most the last 4 turns (~1.8k chars) so routing costs <$0.00005 per turn.
  const recent = messages.slice(-4);
  const lines: string[] = [];
  for (const m of recent) {
    const who = m.role === 'model' ? 'Assistant' : 'User';
    const text = (m.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const hasMedia = Array.isArray(m.attachments) && m.attachments.length > 0;
    const mediaTag = hasMedia ? ` [${m.attachments!.length} image(s) attached]` : '';
    if (text || hasMedia) {
      lines.push(`${who}: ${text}${mediaTag}`.trim());
    }
  }
  return lines.join('\n').slice(0, MAX_ROUTER_CONTEXT_CHARS);
}

/**
 * Canonically routes a chat turn through `gemini-decision-2` to pick the cheapest model
 * and thinking depth that preserves full answer quality.
 */
export async function routeChatTurnWithDecision(input: {
  apiKey?: string;
  /** Optional OpenAI API key for zero-output `/v1/decisions` (`gpt-6-luna`) fallback. */
  openaiApiKey?: string;
  /** True when OpenAI models can run. */
  openai?: boolean;
  /** True when Anthropic models (`claude-haiku-5-5`) can run for routine tool-calling turns. */
  anthropic?: boolean;
  userId?: string;
  mode?: 'auto' | 'fast' | 'deep';
  envModel?: string;
  fallbackThinkingLevel: ThinkingLevel;
  messages: ReadonlyArray<{ role: 'user' | 'model'; text: string; attachments?: unknown[] }>;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<ChatTurnRouteDecision> {
  const now = input.now ?? Date.now();
  const standardModel = input.openai ? STANDARD_CHAT_MODEL : standardAgentModel(now);
  // Explicit deep mode always uses Helium at high thinking.
  if (input.mode === 'deep') {
    return {
      tier: 'complex',
      model: DEFAULT_EDGE_CHAT_MODEL,
      thinkingLevel: 'high',
      source: 'explicit_mode',
    };
  }

  // Explicit fast mode always uses the standard model at low thinking.
  if (input.mode === 'fast') {
    return {
      tier: 'simple',
      model: standardModel,
      thinkingLevel: 'low',
      source: 'explicit_mode',
    };
  }

  // Respect non-default explicit CHAT_MODEL overrides (e.g. testing or pinned model).
  const envModel = input.envModel?.trim();
  if (envModel && envModel !== DEFAULT_EDGE_CHAT_MODEL) {
    return {
      tier: 'standard',
      model: envModel,
      thinkingLevel: input.fallbackThinkingLevel,
      source: 'env_override',
    };
  }

  const routerInput = buildRouterInput(input.messages);
  if ((!input.apiKey?.trim() && !input.openaiApiKey?.trim()) || !routerInput) {
    return {
      tier: 'standard',
      model: standardModel,
      thinkingLevel: input.fallbackThinkingLevel,
      source: 'heuristic_fallback',
    };
  }

  const decision = await runGeminiDecision({
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.openaiApiKey ? { openaiApiKey: input.openaiApiKey } : {}),
    inputText: routerInput,
    feature: 'chat_route',
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    timeoutMs: 3_000,
    questions: {
      tier: {
        type: 'choice',
        instructions:
          'Classify the complexity of the latest User message for routing between a fast agentic model and a frontier deep-reasoning model.',
        criteria: {
          simple:
            'Greetings, acknowledgements, casual banter, simple factual lookups, timers, weather, quick status checks, or straightforward single-step tool calls.',
          standard:
            'Normal assistant tasks: checking email/calendar/files, multi-step tool calling, drafting messages, web research, summarizing, scheduling, or image questions.',
          complex:
            'Hard multi-constraint reasoning, architecture/coding design, nuanced financial/legal/medical analysis, ambiguous high-stakes decisions, or deep synthesis across many constraints.',
        },
      },
      needs_care: {
        type: 'noul',
        instructions:
          "Does handling the latest User message involve the user's own accounts, files or running work, or an action with consequences?",
        criteria: {
          true_description:
            'Reading or changing email, calendar, documents, tasks or connected apps; sending, buying, booking, cancelling or deleting; saving personal facts or reminders; confirming or continuing such an action; or advice on health, legal, money or safety.',
          false_description:
            'Greetings, thanks, small talk, general knowledge, translations, short rewrites of given text, weather, time, countdown timers, nearby places or playing media.',
        },
      },
      needs_deep_thinking: {
        type: 'noul',
        instructions:
          'Does answering the latest User message well require extended step-by-step reasoning rather than a quick direct response?',
      },
      needs_any_tool: {
        type: 'noul',
        instructions:
          'Does answering the latest User message require calling any tool (web search, timers, nearby places, travel time, memory recall, email, calendar, files, reminders, TV, clipboard, or background work) rather than replying directly from conversation or general knowledge?',
        criteria: {
          true_description:
            'Needs live web info, current news/scores/prices/products/plans/features, nearby places, travel ETA, setting/checking a timer or reminder, checking/changing email/calendar/files/apps, looking up saved personal info, or taking an action.',
          false_description:
            'Pure greetings, thanks, banter, emotional reactions, jokes, translations, unit conversions, static general knowledge, or quick opinion/banter with no tool needed.',
        },
      },
      needs_personal_context: {
        type: 'noul',
        instructions:
          'Does answering the latest User message depend on personal memories, contacts, saved facts, active tasks, connected apps, or earlier cross-channel context?',
      },
      needs_weather: {
        type: 'noul',
        instructions: 'Does the latest User message ask about local weather, temperature, rain, or forecast?',
      },
      quick_lookup_kind: {
        type: 'choice',
        instructions:
          'If the latest User message is a standalone read-only lookup that one fast web search, places lookup, or travel-time check can answer right away, pick which kind; otherwise pick none.',
        criteria: {
          none: 'Not a standalone web/places/travel lookup (chat, greetings, basic trivia/capitals/definitions/math/translations any model knows without searching, local weather already in ambient context, personal email/calendar/files, timers, reminders, actions, or multi-part questions).',
          web_fact: 'Factual/reference lookup that genuinely benefits from searching the web (product specs, software docs, niche facts, company/event details, or prices), NOT basic static trivia or definitions.',
          web_live: 'Live or time-sensitive web lookup: current news, sports scores, stock/crypto/exchange prices, flight status, or weather in ANOTHER city.',
          places: 'Finding nearby or local restaurants, coffee shops, pharmacies, bars, stores, or points of interest.',
          travel_time: 'Asking for travel time, ETA, directions, or traffic from current location or an origin to a destination.',
        },
      },
      routine_tools_ok: {
        type: 'noul',
        instructions:
          'Can this standard turn be handled cleanly by a fast routine tool-calling model (reading email/calendar/Drive/MCP, checking status, setting a straightforward reminder, or answering a simple image question) WITHOUT sending external messages, spending money, cancelling/booking, multi-constraint logic, or tricky math/timezone arithmetic?',
      },
      likely_needs_cloud_vm: {
        type: 'noul',
        instructions:
          'Does handling the latest User message likely require a cloud browser or Linux shell machine (buying, booking, seat maps, checking store/bill portals, screenshots, multi-site shopping, or coding/git) rather than answering inline via chat/email/calendar/search?',
      },
    },
  });

  const tierChoice = decision?.answers.tier?.choice;
  const deepProb = decision?.answers.needs_deep_thinking?.noul ?? 0;
  const careProb = decision?.answers.needs_care?.noul ?? 1;
  const likelyNeedsCloudVm = (decision?.answers.likely_needs_cloud_vm?.noul ?? 0) >= 0.8;

  const toolProb = decision?.answers.needs_any_tool?.noul;
  const personalProb = decision?.answers.needs_personal_context?.noul;
  const weatherProb = decision?.answers.needs_weather?.noul;
  const lookupAnswer = decision?.answers.quick_lookup_kind;
  const rawLookup = lookupAnswer?.choice as ChatPrefetchKind | undefined;
  const lookupConf = lookupAnswer?.confidence ?? 0;
  const prefetchKind: ChatPrefetchKind =
    rawLookup && VALID_PREFETCH_KINDS.has(rawLookup) && rawLookup !== 'none' && lookupConf >= PREFETCH_MIN_CONFIDENCE
      ? rawLookup
      : 'none';
  const routineToolsProb = decision?.answers.routine_tools_ok?.noul;

  const fastLane: ChatTurnFastLane = {
    skipTools: false,
    streamDirectly: false,
    needsPersonalContext: typeof personalProb === 'number' ? personalProb > PURE_CHAT_MAX_PERSONAL_PROB : true,
    needsWeather: typeof weatherProb === 'number' ? weatherProb >= 0.35 : true,
    prefetchKind,
  };

  if (tierChoice === 'complex' || deepProb >= 0.75) {
    return {
      tier: 'complex',
      model: DEFAULT_EDGE_CHAT_MODEL,
      thinkingLevel: deepProb >= 0.85 ? 'high' : 'medium',
      source: 'decision_model',
      confidence: decision?.answers.tier?.confidence,
      probabilities: decision?.answers.tier?.probabilities,
      fastLane,
      ...(likelyNeedsCloudVm ? { likelyNeedsCloudVm: true } : {}),
    };
  }

  const last = input.messages[input.messages.length - 1];
  const hasAttachments = Boolean(last?.attachments?.length);
  const isLight =
    tierChoice === 'simple' &&
    (decision?.answers.tier?.confidence ?? 0) >= LIGHT_MIN_CONFIDENCE &&
    deepProb <= LIGHT_MAX_DEEP &&
    careProb <= LIGHT_MAX_CARE &&
    !hasAttachments;
  if (isLight) {
    const isPureChat =
      typeof toolProb === 'number' &&
      toolProb <= PURE_CHAT_MAX_TOOL_PROB &&
      typeof personalProb === 'number' &&
      personalProb <= PURE_CHAT_MAX_PERSONAL_PROB &&
      prefetchKind === 'none';
    return {
      tier: 'simple',
      model: input.openai ? LIGHT_CHAT_MODEL : LIGHT_UTILITY_MODEL,
      // Maps to `reasoning.effort: 'none'` on OpenAI `gpt-6-luna` (32/32 on model-eval) and `'minimal'` on Flash-Lite.
      thinkingLevel: 'minimal',
      source: 'decision_model',
      confidence: decision?.answers.tier?.confidence,
      probabilities: decision?.answers.tier?.probabilities,
      fastLane: {
        ...fastLane,
        skipTools: isPureChat,
        streamDirectly: isPureChat,
      },
    };
  }

  if (tierChoice === 'simple' || tierChoice === 'standard') {
    const canUseRoutineHaiku =
      Boolean(input.anthropic) &&
      typeof routineToolsProb === 'number' &&
      routineToolsProb >= ROUTINE_TOOLS_MIN_PROB &&
      deepProb <= ROUTINE_TOOLS_MAX_DEEP;
    if (canUseRoutineHaiku) {
      return {
        tier: 'standard',
        model: ROUTINE_TOOLS_CHAT_MODEL,
        thinkingLevel: 'low',
        source: 'decision_model',
        confidence: decision?.answers.tier?.confidence,
        probabilities: decision?.answers.tier?.probabilities,
        fastLane,
        ...(likelyNeedsCloudVm ? { likelyNeedsCloudVm: true } : {}),
      };
    }
    // Only reuse warm Helium medium when running on Gemini (no OpenAI key); with OpenAI active,
    // `gpt-6.1-terra` already keeps a 12h warm cache at $1/$5 vs Helium's $1.50/$7.50.
    const warm = input.openai ? null : warmStandardRoute(input.userId, now);
    return {
      tier: 'standard',
      model: warm?.model ?? standardModel,
      thinkingLevel: warm?.thinkingLevel ?? (deepProb >= 0.4 ? 'medium' : 'low'),
      source: 'decision_model',
      confidence: decision?.answers.tier?.confidence,
      probabilities: decision?.answers.tier?.probabilities,
      fastLane,
      ...(likelyNeedsCloudVm ? { likelyNeedsCloudVm: true } : {}),
    };
  }

  // If Decisions API is unavailable/unreachable, fall back cleanly to default chat model & heuristic thinking.
  return {
    tier: 'standard',
    model: input.openai ? STANDARD_CHAT_MODEL : DEFAULT_EDGE_CHAT_MODEL,
    thinkingLevel: input.fallbackThinkingLevel,
    source: 'heuristic_fallback',
  };
}

/**
 * Checks a light model's reply before it is shown. Only for replies written without running a tool,
 * where the usual failure is claiming, promising or declining something a tool should have done.
 * If the check itself fails, the reply stands: the router was already confident.
 */
export async function isLightReplyGood(input: {
  apiKey?: string;
  openaiApiKey?: string;
  userId?: string;
  messages: ReadonlyArray<{ role: 'user' | 'model'; text: string; attachments?: unknown[] }>;
  reply: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const decision = await runGeminiDecision({
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.openaiApiKey ? { openaiApiKey: input.openaiApiKey } : {}),
    inputText: `${buildRouterInput(input.messages)}\n\nProposed reply: ${input.reply.slice(0, 1_500)}`,
    feature: 'chat_reply_check',
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    timeoutMs: 1_500,
    questions: {
      answers_message: {
        type: 'noul',
        instructions: 'Does the Proposed reply fully and sensibly respond to the latest User message, in the same language?',
      },
      unbacked_action: {
        type: 'noul',
        instructions:
          'Does the Proposed reply claim an action was done, promise to do or look something up, or say it cannot access or do something?',
      },
    },
  });
  const answers = decision?.answers.answers_message?.noul;
  const unbacked = decision?.answers.unbacked_action?.noul;
  return !(typeof answers === 'number' && answers < 0.5) && !(typeof unbacked === 'number' && unbacked >= 0.5);
}
