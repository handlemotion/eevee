/**
 * Canonical first-class turn router powered by `gemini-decision-2` ($0.10/1M input, $0 output).
 *
 * Evaluates each incoming chat turn in a single ~120ms forward pass to pick the
 * optimal model tier and thinking level:
 * - `simple` / `standard` turns -> `gemini-3.8-flash` ($0.75/$3.75, 2x cheaper than Helium,
 *   engineered for autonomous agents & tool calling)
 * - `complex` turns -> `gemini-helium` ($1.50/$7.50, frontier reasoning reserved for when it matters)
 *
 * Explicit user overrides (`mode: 'deep'`, custom `CHAT_MODEL` env override) are respected.
 */

import { DEFAULT_EDGE_CHAT_MODEL, FAST_AGENT_MODEL } from './constants.js';
import type { ThinkingLevel } from './edge-chat.js';
import { runGeminiDecision } from '../proactive/decision-model.js';

export type ChatRouteTier = 'simple' | 'standard' | 'complex';

export interface ChatTurnRouteDecision {
  tier: ChatRouteTier;
  model: string;
  thinkingLevel: ThinkingLevel;
  source: 'decision_model' | 'explicit_mode' | 'env_override' | 'heuristic_fallback';
  confidence?: number;
  probabilities?: Record<string, number>;
}

const MAX_ROUTER_CONTEXT_CHARS = 1_800;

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
  userId?: string;
  mode?: 'auto' | 'fast' | 'deep';
  envModel?: string;
  fallbackThinkingLevel: ThinkingLevel;
  messages: ReadonlyArray<{ role: 'user' | 'model'; text: string; attachments?: unknown[] }>;
  fetchImpl?: typeof fetch;
}): Promise<ChatTurnRouteDecision> {
  // Explicit deep mode always uses Helium at high thinking.
  if (input.mode === 'deep') {
    return {
      tier: 'complex',
      model: DEFAULT_EDGE_CHAT_MODEL,
      thinkingLevel: 'high',
      source: 'explicit_mode',
    };
  }

  // Explicit fast mode always uses Gemini 3.8 Flash at low thinking.
  if (input.mode === 'fast') {
    return {
      tier: 'simple',
      model: FAST_AGENT_MODEL,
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
  if (!input.apiKey?.trim() || !routerInput) {
    return {
      tier: 'standard',
      model: FAST_AGENT_MODEL,
      thinkingLevel: input.fallbackThinkingLevel,
      source: 'heuristic_fallback',
    };
  }

  const decision = await runGeminiDecision({
    apiKey: input.apiKey,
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
      needs_deep_thinking: {
        type: 'noul',
        instructions:
          'Does answering the latest User message well require extended step-by-step reasoning rather than a quick direct response?',
      },
    },
  });

  const tierChoice = decision?.answers.tier?.choice;
  const deepProb = decision?.answers.needs_deep_thinking?.noul ?? 0;

  if (tierChoice === 'complex' || deepProb >= 0.75) {
    return {
      tier: 'complex',
      model: DEFAULT_EDGE_CHAT_MODEL,
      thinkingLevel: deepProb >= 0.85 ? 'high' : 'medium',
      source: 'decision_model',
      confidence: decision?.answers.tier?.confidence,
      probabilities: decision?.answers.tier?.probabilities,
    };
  }

  if (tierChoice === 'simple') {
    return {
      tier: 'simple',
      model: FAST_AGENT_MODEL,
      thinkingLevel: 'low',
      source: 'decision_model',
      confidence: decision?.answers.tier?.confidence,
      probabilities: decision?.answers.tier?.probabilities,
    };
  }

  if (tierChoice === 'standard') {
    return {
      tier: 'standard',
      model: FAST_AGENT_MODEL,
      thinkingLevel: deepProb >= 0.4 ? 'medium' : 'low',
      source: 'decision_model',
      confidence: decision?.answers.tier?.confidence,
      probabilities: decision?.answers.tier?.probabilities,
    };
  }

  // If Decisions API is unavailable/unreachable, fall back cleanly to default chat model & heuristic thinking.
  return {
    tier: 'standard',
    model: DEFAULT_EDGE_CHAT_MODEL,
    thinkingLevel: input.fallbackThinkingLevel,
    source: 'heuristic_fallback',
  };
}
