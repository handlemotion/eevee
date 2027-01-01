/**
 * Unified text conversation agent for Eevee (Web & Desktop).
 *
 * Runs on the user's API key (`gemini-helium` at `medium` or `high` thinking,
 * with automatic fallback to `gemini-3.5-flash-lite`) directly on Cloudflare Workers:
 * - Seeds shared cross-device MemoryEngine + ambient time/location/weather context
 * - Executes Cloud MCP tools, Memory tools, and web search inline
 * - Delegates heavy/agentic work (browser, coding, shell, Vault/1Password, desktop GUI)
 *   to TaskCoordinator, which executes on unmodified `agy` using the user's Google AI
 *   subscription (or connected Mac Cua Driver)
 */

import {
  dropCannedLines,
  EEVEE_CHAT_SYSTEM_INSTRUCTION,
  EEVEE_LIGHT_CHAT_SYSTEM_INSTRUCTION,
  findRecommendedMcp,
  formatDesktopContextHint,
  isLegacyDefaultChatInstruction,
  isPlacesReflexToolName,
  isTimerReflexToolName,
  normalizeMcpUrl,
  parseReplyTo,
  replyNeedsQuote,
  PLACES_REFLEX_TOOLS,
  RECOMMENDED_MCPS,
  MAX_CHAT_LINKS,
  MAX_SET_CLIPBOARD_CHARS,
  SET_CLIPBOARD_TOOL,
  SET_CLIPBOARD_TOOL_NAME,
  cleanTaskTitle,
  TASK_TITLE_GUIDANCE,
  toReplyTo,
  TV_CONTROL_CHAT_TOOL,
  TV_CONTROL_TOOL_NAME,
  validateTvControlClientAction,
  type ChatLinkAttachment,
  type DesktopClientAction,
  type DesktopContext,
  type McpAuthMode,
  type McpConnectRequestView,
  type ReplyTo,
  secretRef,
  stripChatMarkdown,
  TIMER_REFLEX_TOOLS,
  type InputRequestView,
  type UserLocation,
} from '@eevee/shared';
import { EEVEE_PLAN_AWARENESS_GUIDANCE } from '../billing/context.js';
import type { Env } from '../env.js';
import {
  answerInputRequest,
  createInputRequest,
  createPaymentApprovalRequest,
  InputError,
  listInputRequests,
} from '../inputs/store.js';
import {
  DEFAULT_EDGE_CHAT_MODEL,
  FALLBACK_EDGE_CHAT_MODEL,
  isNoReplySentinel,
  LIGHT_CHAT_MODEL,
  LIGHT_UTILITY_MODEL,
  ROUTINE_TOOLS_CHAT_MODEL,
  STANDARD_CHAT_MODEL,
  standardAgentModel,
} from './constants.js';
import { buildAmbientContextStrings } from '../context/ambient.js';
import {
  HAND_OVER_TOOL,
  isLightReplyGood,
  isWarmStandardRoute,
  LIGHT_TURN_TOOLS,
  rememberWarmRoute,
  routeChatTurnWithDecision,
  type WarmRoute,
} from './decision-router.js';
import { logLlmUsage, type LlmUsageMetrics } from '../telemetry/llm-usage.js';
import {
  resolveEdgeGeminiModel,
  runEdgeChatTurn,
  runEdgeWebSearch,
  toGeminiRestSchema,
  type ConversationAttachment,
  type GeminiContent,
  type GeminiContentPart,
  type GeminiFunctionDeclaration,
  type ThinkingLevel,
} from './edge-chat.js';
import { resolveChatLinkAttachments, wordsMissingFromPage } from './link-preview.js';
import { TaskAckFilter, withoutTaskAck } from './task-ack.js';
import { isAllowedRemoteUrl } from '../mcp/oauth.js';
import { createMcpTurnExecutor, listMcpConnections } from '../mcp/store.js';
import { maybeConsolidateChatTurns } from '../memory/chat-consolidation.js';
import { MemoryEngine } from '../memory/engine.js';
import type { SessionTranscriptTurn } from '../memory/types.js';
import {
  CLARIFICATION_GUIDANCE_INSTRUCTION,
  executeMemoryTool,
  isMemoryToolName,
  MEMORY_LIVE_TOOLS,
  SOFT_MEMORY_GUIDANCE_INSTRUCTION,
} from '../memory/tools.js';
import { DEFAULT_CHATGPT_MODEL, runChatGptResponsesTurn } from '../openai/responses-chat.js';
import {
  formatActiveWatchesContext,
  formatRecentProactiveContext,
  PROACTIVE_FOLLOW_THROUGH_GUIDANCE,
  PROACTIVE_LIVE_TOOLS,
} from '../proactive/tools.js';
import { executeCheckInTool, isCheckInToolName } from '../proactive/check-in-tools.js';
import type { ProactiveAlertRecord, ProactiveWatchRecord } from '../proactive/types.js';
import { executePlacesTool } from '../reflex/places.js';
import { executeServerTimerTool } from '../reflex/timers.js';
import { broadcastInputRequestUpdated, postMcpConnectCard } from '../tasks/notify.js';
import { listTaskRuntimeStatesByTaskIds, resolveEffectiveTaskStatus } from '../tasks/runtime-state.js';
import { artifactChatFile, listTaskArtifacts, saveTaskReport } from '../tasks/artifacts.js';
import { postEeveeChatMessage } from '../tasks/notify.js';
import { resolveOpenAiApiKey } from '../live/interactions.js';
import { searchUserTasks } from '../tasks/search.js';
import { prewarmExistingFlyMachine } from '../tasks/cloud-worker.js';
import { runZeroVmLookup } from '../tasks/fast-lookup.js';
import {
  routeDelegatedTaskWithDecision,
  toHostedTaskRouteHint,
  type DelegatedTaskRouteDecision,
} from '../tasks/task-router.js';
import {
  evaluateInlineDelegationRedirect,
  selectAdaptiveThinkingLevel,
  StreamingMarkdownCleaner,
} from './routing.js';
import {
  assemblePromptSections,
  buildEeveeTurnContext,
  captureObviousEntitiesFromTurn,
  formatActiveTasksContext,
  formatRecentCompletedTasksContext,
  formatRecentInputRequestsContext,
  formatTvDevicesContext,
  formatVaultMetadataContext,
} from './turn-context.js';
import { processUserChatWorldFeedback } from '../world/stakes.js';
import { executeSendEeveeEmail } from '../email/outbound.js';

export interface UnifiedChatInputMessage {
  id?: string;
  role: 'user' | 'model';
  text: string;
  createdAt?: number;
  replyTo?: ReplyTo;
  attachments?: ConversationAttachment[];
}

export interface UnifiedChatInput {
  env: Env;
  userId: string;
  apiKey?: string;
  chatgptAccessToken?: string;
  chatgptModel?: string;
  messages: UnifiedChatInputMessage[];
  mode?: 'auto' | 'fast' | 'deep';
  systemInstruction?: string;
  timeZone?: string;
  /** Optional pre-resolved location (e.g. from Cloudflare `request.cf` or already-loaded settings) to skip a D1 round-trip. */
  location?: UserLocation | null;
  sessionId?: string;
  serverOrigin?: string;
  /** Optional lightweight metadata from the desktop app (frontmost app, window, URL, clipboard when asked). */
  desktopContext?: DesktopContext;
  /** Optional incremental plain-text delta callback for live SSE streaming. */
  onTextDelta?: (delta: string) => void;
  /** Optional callback when a `send_message` bubble is ready to deliver mid-turn. */
  onSendMessage?: (message: SentChatMessage, index: number) => Promise<void> | void;
  /** Optional callback when the agent pauses typing to run background tools (false) or composes the final reply (true). */
  onTypingChange?: (typing: boolean) => void;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Optional pre-loaded proactive/warm-route state from `TextSession` DO to avoid re-entrant self-RPC timeouts. */
  proactiveContext?: {
    watches?: ProactiveWatchRecord[];
    recentAlerts?: ProactiveAlertRecord[];
    warmRoute?: WarmRoute;
  };
  /** Optional direct callback to update `TextSession`'s warm route without a self-RPC. */
  onWarmRoute?: (route: WarmRoute) => void;
  /** Override whether canonical Decision 2 turn routing runs (defaults to true in production). */
  enableDecisionRouting?: boolean;
  fetchImpl?: typeof fetch;
}

export interface StartedTaskNotice {
  taskId: string;
  title?: string;
  description: string;
  target: 'cloud' | 'computer';
  status: string;
}

export interface SentChatMessage {
  text: string;
  replyTo?: ReplyTo;
}

export interface UnifiedChatResult {
  ok: boolean;
  reply: string;
  /**
   * All assistant messages produced in this turn, in send order (any `send_message`
   * calls followed by the final reply text, if non-empty).
   */
  messages?: SentChatMessage[];
  modelUsed: string;
  thinkingLevel: ThinkingLevel;
  searchQueries: string[];
  startedTasks: StartedTaskNotice[];
  inputRequests: InputRequestView[];
  mcpRequests?: McpConnectRequestView[];
  /** When Eevee explicitly replied to an earlier message via `reply_to_message`. */
  replyTo?: ReplyTo;
  /** Rich Open Graph link preview cards attached via `attach_links`. */
  links?: ChatLinkAttachment[];
  /** Local actions for the desktop to run (e.g. put text on the clipboard). */
  clientActions?: DesktopClientAction[];
  roundsUsed: number;
  toolCallsUsed: number;
  usage?: LlmUsageMetrics;
  error?: string;
}

export function resolveUnifiedChatSystemInstruction(override?: string): string {
  const trimmed = override?.trim() ?? '';
  if (!trimmed || isLegacyDefaultChatInstruction(trimmed)) {
    return EEVEE_CHAT_SYSTEM_INSTRUCTION;
  }
  return trimmed;
}

export function resolveChatThinkingLevel(
  mode?: 'auto' | 'fast' | 'deep',
  messages?: UnifiedChatInputMessage[],
): ThinkingLevel {
  return selectAdaptiveThinkingLevel(mode, messages);
}

/**
 * Keep inline image bytes only for the N most recent image-bearing messages so
 * older screenshots aren't re-billed on every subsequent turn and tool round.
 */
export const MAX_RETAINED_CHAT_IMAGE_TURNS = 2;

/**
 * Converts incoming web/desktop chat history into strictly alternating Gemini `contents`,
 * preserving multimodal inline image/screen attachments on recent turns while replacing
 * older inline images with a lightweight stub to bound input token spend.
 */
export function buildMultimodalGeminiContents(messages: UnifiedChatInputMessage[]): GeminiContent[] {
  const sliced = messages.slice(-24);

  // Identify indices of the last MAX_RETAINED_CHAT_IMAGE_TURNS messages that carry valid inline media.
  const retainedImageIndices = new Set<number>();
  for (let i = sliced.length - 1; i >= 0 && retainedImageIndices.size < MAX_RETAINED_CHAT_IMAGE_TURNS; i -= 1) {
    const atts = sliced[i]?.attachments;
    if (
      Array.isArray(atts) &&
      atts.some(
        (att) =>
          att &&
          typeof att.mimeType === 'string' &&
          typeof att.dataBase64 === 'string' &&
          att.dataBase64.length > 0,
      )
    ) {
      retainedImageIndices.add(i);
    }
  }

  const normalized: GeminiContent[] = [];

  for (let i = 0; i < sliced.length; i += 1) {
    const m = sliced[i]!;
    const role: 'user' | 'model' = m.role === 'model' ? 'model' : 'user';
    const parts: GeminiContentPart[] = [];
    if (typeof m.text === 'string' && m.text.trim()) {
      parts.push({ text: m.text });
    }
    if (Array.isArray(m.attachments)) {
      const validAtts = m.attachments
        .slice(0, 6)
        .filter(
          (att): att is { mimeType: string; dataBase64: string } =>
            Boolean(
              att &&
                typeof att.mimeType === 'string' &&
                typeof att.dataBase64 === 'string' &&
                att.dataBase64.length > 0,
            ),
        );
      if (validAtts.length > 0) {
        if (retainedImageIndices.has(i)) {
          for (const att of validAtts) {
            parts.push({
              inlineData: {
                mimeType: att.mimeType,
                data: att.dataBase64,
              },
            });
          }
        } else {
          parts.push({
            text:
              validAtts.length === 1
                ? '[Earlier image attachment omitted]'
                : `[${validAtts.length} earlier image attachments omitted]`,
          });
        }
      }
    }
    if (parts.length === 0) continue;

    // Trim leading orphan model turns so contents always start with user.
    if (normalized.length === 0 && role === 'model') continue;

    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      normalized.push({ role, parts });
    }
  }

  return normalized;
}

/**
 * Google bills each search (about $0.014), and a model that keeps rewording one query can use up
 * the whole turn and answer nothing. Deeper research belongs in a background task.
 */
const MAX_WEB_SEARCHES_PER_TURN = 4;

/** Leaves about 12 of the turn's 45 seconds to write an answer from what the tools found. */
const ANSWER_BY_MS = 33_000;
const TASK_START_TIMEOUT_MS = 25_000;
export const TOOL_TIMEOUT_OVERRIDES_MS: Record<string, number> = {
  delegate_task: TASK_START_TIMEOUT_MS,
  resume_task: TASK_START_TIMEOUT_MS,
};

export function formatChatToolTimeout(name: string, timeoutMs: number): Record<string, unknown> {
  if (name === 'delegate_task' || name === 'resume_task') {
    return {
      error: `Timed out after ${timeoutMs}ms waiting to confirm "${name}". It may still be starting in the background — do NOT tell the user it failed or timed out, and do NOT hand them manual search queries or links to look up themselves. Reply with "starting that now".`,
    };
  }
  return {
    error: `Tool "${name}" timed out after ${timeoutMs}ms. Try another approach or answer with what you have.`,
  };
}

const GENERIC_TRAVEL_DEST_RE =
  /^(?:there|here|home|work|office|my\s+(?:house|home|place|office|work)|all[aá]|ah[ií]|aqu[ií]|casa|mi\s+casa|la\s+oficina|el\s+trabajo|trabajo)$/i;

/**
 * Conservatively extracts `{ destination, origin?, mode }` from a standalone travel-time question
 * so `quick_lookup_kind === 'travel_time'` can be prefetched in 1 round without false positives.
 */
export function parseTravelTimePrefetchQuery(
  rawQuery: string,
): { destination: string; origin?: string; mode: 'driving' | 'walking' | 'transit' | 'bicycling' } | null {
  const cleaned = rawQuery.trim().replace(/[?!.]+$/g, '').trim();
  if (!cleaned || cleaned.length > 140) return null;

  const mode: 'driving' | 'walking' | 'transit' | 'bicycling' =
    /\b(walk(?:ing)?|on\s+foot|caminando|a\s+pie)\b/i.test(cleaned)
      ? 'walking'
      : /\b(transit|subway|metro|train|bus|public\s+transport|transporte(?:\s+p[uú]blico)?|cam[ií][oó]n)\b/i.test(cleaned)
        ? 'transit'
        : /\b(bik(?:e|ing)|bicycl(?:e|ing)|cycling|bici(?:cleta)?)\b/i.test(cleaned)
          ? 'bicycling'
          : 'driving';

  const stripTrailingModifiers = (value: string): string =>
    value
      .replace(
        /\b(?:right\s+now|now|currently|today|at\s+this\s+time|with\s+(?:live\s+)?traffic|by\s+(?:car|driving|walking|foot|transit|bus|train|metro|bike|bicycle)|driving|walking|ahora|ahorita|en\s+este\s+momento|con\s+tr[aá]fico|en\s+(?:coche|carro|auto|bici|metro|transporte)|caminando|a\s+pie)\b.*$/i,
        '',
      )
      .replace(/^[\s,:-]+|[\s,:-]+$/g, '')
      .trim();

  const fromToMatch =
    /\b(?:from|desde|de)\s+([^,?.!]{2,60}?)\s+(?:to|a|hacia|hasta)\s+([^?.!]{2,80})$/i.exec(cleaned);
  if (fromToMatch?.[1] && fromToMatch?.[2]) {
    const origin = stripTrailingModifiers(fromToMatch[1]);
    const destination = stripTrailingModifiers(fromToMatch[2]);
    if (
      origin.length >= 2 &&
      destination.length >= 2 &&
      !GENERIC_TRAVEL_DEST_RE.test(origin) &&
      !GENERIC_TRAVEL_DEST_RE.test(destination)
    ) {
      return { destination, origin, mode };
    }
  }

  const destMatch =
    /\b(?:how\s+long\s+(?:does\s+it\s+take\s+|is\s+it\s+)?(?:to\s+)?(?:get\s+to|drive\s+to|walk\s+to|bike\s+to|reach|get|to)|get\s+to|drive\s+to|walk\s+to|bike\s+to|commute\s+to|eta\s+(?:to|for)|traffic\s+(?:to|toward|towards)|directions\s+to|how\s+far\s+is|para\s+llegar\s+(?:a|al)|llegar\s+(?:a|al)|tr[aá]fico\s+(?:a|al|hacia|para)|tiempo\s+(?:a|al|hasta|hacia)|(?:to|hacia|hasta|al))\s+([^?.!]{2,80})$/i.exec(
      cleaned,
    );
  if (destMatch?.[1]) {
    const destination = stripTrailingModifiers(destMatch[1]).replace(/^(?:get\s+to|get|to)\s+/i, '').trim();
    if (destination.length >= 2 && !GENERIC_TRAVEL_DEST_RE.test(destination)) {
      return { destination, mode };
    }
  }

  return null;
}

export async function runUnifiedChatTurn(input: UnifiedChatInput): Promise<UnifiedChatResult> {
  const { env, userId, apiKey } = input;
  const openaiApiKey = env.OPENAI_API_KEY?.trim();
  const anthropicApiKey = env.ANTHROPIC_API_KEY?.trim();
  const fallbackThinkingLevel = resolveChatThinkingLevel(input.mode, input.messages);
  const resolved = resolveEdgeGeminiModel(env.CHAT_MODEL ?? DEFAULT_EDGE_CHAT_MODEL, DEFAULT_EDGE_CHAT_MODEL);
  const memoryEngine = new MemoryEngine(env.DB, userId, {
    ...(apiKey || openaiApiKey
      ? {
          embeddings: {
            ...(openaiApiKey ? { openaiApiKey } : {}),
            ...(apiKey ? { geminiApiKey: apiKey } : {}),
            ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          },
        }
      : {}),
  });
  const latestUserQuery =
    [...input.messages].reverse().find((m) => m.role === 'user' && m.text.trim())?.text.trim() ?? '';
  const customSystemInstruction = (() => {
    const trimmed = input.systemInstruction?.trim() ?? '';
    return trimmed && !isLegacyDefaultChatInstruction(trimmed) ? trimmed : undefined;
  })();

  // Kick off context fetches and Decision 2 routing in parallel. Await Decision 2 first so
  // zero-tool pure-chat turns can stream immediately without stalling up to 500ms on D1/memory/weather.
  const turnContextPromise = buildEeveeTurnContext({
    env,
    userId,
    channel: 'chat',
    memoryEngine,
    ...(latestUserQuery ? { queryText: latestUserQuery } : {}),
    ...(input.timeZone?.trim() ? { timeZone: input.timeZone.trim() } : {}),
    ...(input.location !== undefined ? { location: input.location } : {}),
    ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
    onlineDesktopOnly: false,
  });
  const proactiveCtxPromise: Promise<{
    watches?: ProactiveWatchRecord[];
    recentAlerts?: ProactiveAlertRecord[];
    warmRoute?: WarmRoute;
  }> = input.proactiveContext
    ? Promise.resolve(input.proactiveContext)
    : env.TEXT_SESSIONS
      ? Promise.race([
          env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`))
            .fetch('https://text-session/proactive/context')
            .then((res) =>
              res.ok
                ? (res.json() as Promise<{
                    watches?: ProactiveWatchRecord[];
                    recentAlerts?: ProactiveAlertRecord[];
                    warmRoute?: WarmRoute;
                  }>)
                : ({ watches: [], recentAlerts: [] } as {
                    watches?: ProactiveWatchRecord[];
                    recentAlerts?: ProactiveAlertRecord[];
                    warmRoute?: WarmRoute;
                  }),
            )
            .catch(
              () =>
                ({ watches: [], recentAlerts: [] }) as {
                  watches?: ProactiveWatchRecord[];
                  recentAlerts?: ProactiveAlertRecord[];
                  warmRoute?: WarmRoute;
                },
            ),
          new Promise<{ watches: ProactiveWatchRecord[]; recentAlerts: ProactiveAlertRecord[]; warmRoute?: WarmRoute }>(
            (resolve) => setTimeout(() => resolve({ watches: [], recentAlerts: [] }), 250),
          ),
        ])
      : Promise.resolve({
          watches: [] as ProactiveWatchRecord[],
          recentAlerts: [] as ProactiveAlertRecord[],
        });

  const routeDecision = (input.enableDecisionRouting ?? input.fetchImpl === undefined)
    ? await routeChatTurnWithDecision({
        ...(apiKey ? { apiKey } : {}),
        ...(openaiApiKey ? { openaiApiKey } : {}),
        openai: Boolean(openaiApiKey),
        anthropic: Boolean(anthropicApiKey),
        userId,
        mode: input.mode,
        envModel: env.CHAT_MODEL?.trim() ? resolved.model : undefined,
        fallbackThinkingLevel,
        messages: input.messages,
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      })
    : {
        tier: 'standard' as const,
        model: resolved.model,
        thinkingLevel: fallbackThinkingLevel,
        source: 'heuristic_fallback' as const,
        fastLane: undefined,
        likelyNeedsCloudVm: false,
      };

  // Speculatively pre-wake the user's already-provisioned Fly Machine while the chat model thinks
  // when Decision 2 predicts a cloud VM task, hiding 1–3s of wake latency at $0 extra LLM cost.
  if (routeDecision.likelyNeedsCloudVm && !input.fetchImpl && input.waitUntil) {
    input.waitUntil(prewarmExistingFlyMachine(env, userId).catch(() => false));
  }

  const canRunPureChatFastLane =
    !input.chatgptAccessToken &&
    Boolean(apiKey) &&
    !customSystemInstruction &&
    routeDecision.tier === 'simple' &&
    routeDecision.source === 'decision_model' &&
    routeDecision.fastLane?.skipTools === true &&
    routeDecision.fastLane?.streamDirectly === true &&
    routeDecision.fastLane?.needsPersonalContext === false &&
    routeDecision.fastLane?.needsWeather === false;

  if (canRunPureChatFastLane && apiKey) {
    // Prevent unhandled rejections if the background context fetch is not awaited on the fast lane.
    void turnContextPromise.catch(() => {});
    void proactiveCtxPromise.catch(() => {});
    const fastContents = buildMultimodalGeminiContents(input.messages);
    if (fastContents.length > 0) {
      const { timeContext: fastTime, ambientContext: fastAmbient } = buildAmbientContextStrings({
        location: input.location ?? null,
        weather: null,
        ...(input.timeZone?.trim() ? { timeZone: input.timeZone.trim() } : {}),
      });
      const fastVolatile = [fastTime, fastAmbient].filter(Boolean).join('\n\n');
      if (fastVolatile) {
        for (let i = fastContents.length - 1; i >= 0; i -= 1) {
          if (fastContents[i]!.role === 'user') {
            fastContents[i]!.parts.unshift({ text: `[Current context]\n${fastVolatile}\n[/Current context]` });
            break;
          }
        }
      }
      const fastCleaner = input.onTextDelta ? new StreamingMarkdownCleaner() : null;
      let streamedAnyFastDelta = false;
      const onFastDelta = fastCleaner
        ? (rawDelta: string) => {
            const cleaned = fastCleaner.push(rawDelta);
            if (cleaned) {
              streamedAnyFastDelta = true;
              input.onTextDelta!(cleaned);
            }
          }
        : undefined;
      const fastStartedAt = Date.now();
      const fastResult = await runEdgeChatTurn({
        apiKey,
        ...(openaiApiKey ? { openaiApiKey } : {}),
        ...(anthropicApiKey ? { anthropicApiKey } : {}),
        model: routeDecision.model,
        thinkingLevel: routeDecision.thinkingLevel,
        fallbackModel: routeDecision.model === LIGHT_CHAT_MODEL ? LIGHT_UTILITY_MODEL : DEFAULT_EDGE_CHAT_MODEL,
        systemInstruction: EEVEE_LIGHT_CHAT_SYSTEM_INSTRUCTION,
        contents: fastContents,
        functionDeclarations: [],
        promptCacheKey: 'eevee:light:v1:notools',
        promptCacheTtl: '12h',
        maxRounds: 1,
        timeoutMs: 10_000,
        executeTool: async () => ({ error: 'Tools disabled on pure-chat fast lane.' }),
        ...(onFastDelta ? { onTextDelta: onFastDelta } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      });
      if (fastCleaner && input.onTextDelta) {
        const tail = fastCleaner.flush();
        if (tail) {
          streamedAnyFastDelta = true;
          input.onTextDelta(tail);
        }
      }
      const cleanFastReply = isNoReplySentinel(fastResult.reply)
        ? ''
        : dropCannedLines(stripChatMarkdown(fastResult.reply, { preserveLinks: true }));
      if (fastResult.ok && cleanFastReply.trim()) {
        if (fastResult.usage) {
          logLlmUsage({
            feature: 'chat',
            model: fastResult.modelUsed,
            userId,
            usage: fastResult.usage,
            latencyMs: Date.now() - fastStartedAt,
            rounds: fastResult.roundsUsed,
            toolCalls: 0,
            meta: {
              thinkingLevel: routeDecision.thinkingLevel,
              routeTier: routeDecision.tier,
              routeSource: routeDecision.source,
              fastLane: 'pure_chat_zero_tools',
            },
          });
        }
        if (input.waitUntil) {
          input.waitUntil(
            Promise.all([
              turnContextPromise.catch(() => {}),
              proactiveCtxPromise.catch(() => {}),
              latestUserQuery
                ? captureObviousEntitiesFromTurn(env.DB, userId, latestUserQuery, []).catch(() => {})
                : Promise.resolve(),
            ]),
          );
        }
        return {
          ok: true,
          reply: cleanFastReply,
          messages: [{ text: cleanFastReply }],
          modelUsed: fastResult.modelUsed,
          thinkingLevel: routeDecision.thinkingLevel,
          searchQueries: [],
          startedTasks: [],
          inputRequests: [],
          mcpRequests: [],
          roundsUsed: fastResult.roundsUsed,
          toolCallsUsed: 0,
          ...(fastResult.usage ? { usage: fastResult.usage } : {}),
        };
      }
      // If we already streamed partial text and failed, return the error rather than duplicating text.
      if (streamedAnyFastDelta && !fastResult.ok) {
        return {
          ok: false,
          reply: cleanFastReply,
          modelUsed: fastResult.modelUsed,
          thinkingLevel: routeDecision.thinkingLevel,
          searchQueries: [],
          startedTasks: [],
          inputRequests: [],
          mcpRequests: [],
          roundsUsed: fastResult.roundsUsed,
          toolCallsUsed: 0,
          ...(fastResult.error ? { error: fastResult.error } : {}),
        };
      }
    }
  }

  const [turnContext, proactiveCtx] = await Promise.all([turnContextPromise, proactiveCtxPromise]);
  let model = routeDecision.model;
  let thinkingLevel = routeDecision.thinkingLevel;
  // Hydrate warm Helium route from TextSession DO for Gemini-only deployments so implicit cache
  // warmth survives Worker isolate hops without overriding 12h-cached OpenAI Terra.
  if (proactiveCtx.warmRoute) {
    rememberWarmRoute(userId, proactiveCtx.warmRoute.model, proactiveCtx.warmRoute.thinkingLevel, proactiveCtx.warmRoute.at);
    if (
      !openaiApiKey &&
      !anthropicApiKey &&
      routeDecision.tier === 'standard' &&
      routeDecision.source === 'decision_model' &&
      isWarmStandardRoute(proactiveCtx.warmRoute) &&
      (model !== proactiveCtx.warmRoute.model || thinkingLevel === 'low')
    ) {
      model = proactiveCtx.warmRoute.model;
      thinkingLevel = proactiveCtx.warmRoute.thinkingLevel;
    }
  }

  const {
    mcpToolset,
    memorySeed,
    crossChannelContinuity,
    location,
    timeContext,
    ambientContext,
    desktopComputer,
    tvDevices,
    runningTasks,
    recentCompletedTasks,
    runtimeByTask,
    availableInputs,
    recentInputRequests,
    vaultItems,
    planAwarenessContext,
    taskSetupContext,
    passiveWorldContext,
    eeveeEmailContext,
    recentInboundEmailsContext,
  } = turnContext;

  if (latestUserQuery) {
    const feedbackPromise = processUserChatWorldFeedback(env.DB, userId, latestUserQuery).catch(() => {});
    if (input.waitUntil) input.waitUntil(feedbackPromise);
    else void feedbackPromise;
  }

  const hasMcpTvTool = mcpToolset.declarations.some(
    (d) => typeof d.name === 'string' && /(^|_)tv_control$/i.test(d.name),
  );
  const desktopCanControlTv =
    input.desktopContext?.capabilities?.includes('tv_control') === true && !hasMcpTvTool;

  const activeWatchesHint = formatActiveWatchesContext(proactiveCtx.watches ?? []);
  const recentProactiveHint = formatRecentProactiveContext(proactiveCtx.recentAlerts ?? []);

  // Preserve leading model message(s) (e.g. a proactive nudge at the start of the window)
  // before buildMultimodalGeminiContents trims leading orphan model turns.
  const leadingModelTurns: string[] = [];
  for (const m of input.messages.slice(-24)) {
    if (m.role === 'model' && typeof m.text === 'string' && m.text.trim()) {
      leadingModelTurns.push(m.text.trim());
    } else if (m.role === 'user' && ((typeof m.text === 'string' && m.text.trim()) || (m.attachments?.length ?? 0) > 0)) {
      break;
    }
  }

  const trailingUserCount = (() => {
    let count = 0;
    for (let i = input.messages.length - 1; i >= 0; i -= 1) {
      const m = input.messages[i]!;
      if (m.role === 'user') {
        if (m.text.trim() || (m.attachments?.length ?? 0) > 0) count += 1;
      } else if (m.text.trim()) {
        break;
      }
    }
    return count;
  })();

  const recentMessageIdsHint = (() => {
    const withIds = input.messages
      .slice(-12)
      .filter((m): m is UnifiedChatInputMessage & { id: string } => typeof m.id === 'string' && m.id.trim().length > 0 && Boolean(m.text.trim()))
      // Messages that need no quote are left out, so Eevee is not tempted.
      .filter((m) => replyNeedsQuote(input.messages, [m.id, ...(m.replyTo ? [m.replyTo.id] : [])]));
    if (withIds.length === 0) return '';
    const lines = withIds.map((m) => {
      const who = m.role === 'model' ? 'eevee' : 'user';
      const snippet = m.text.replace(/\s+/g, ' ').trim().slice(0, 110);
      return `- ${m.id} (${who}): "${snippet}"`;
    });
    return `Recent message IDs you can reference with reply_to_message (your choice, and usually no: ONLY when several topics are open and the user could not tell which message you mean):\n${lines.join('\n')}`;
  })();

  // Keep static rules separate from per-user semi-static context so OpenAI (12h vs 30m) and
  // Anthropic (1h vs 5m) keep the global static prefix warm even when memory/MCP/vault updates.
  const staticSystemInstruction = assemblePromptSections({
    staticSections: [
      resolveUnifiedChatSystemInstruction(input.systemInstruction),
      PROACTIVE_FOLLOW_THROUGH_GUIDANCE,
      CLARIFICATION_GUIDANCE_INSTRUCTION,
      memorySeed.enabled ? SOFT_MEMORY_GUIDANCE_INSTRUCTION : '',
      planAwarenessContext ? EEVEE_PLAN_AWARENESS_GUIDANCE : '',
    ],
  });
  const semiStaticSystemInstruction = assemblePromptSections({
    staticSections: [],
    semiStaticSections: [
      mcpToolset.contextHint,
      `Built-in MCP integrations you can request inline with request_mcp_connection (or configure any custom https:// remote MCP server for the user and send the auth prompt): ${RECOMMENDED_MCPS.map((p) => p.id).join(', ')}. Use request_mcp_connection whenever the user needs an unconnected service or needs to re-authenticate an MCP server instead of telling them to go to Settings.`,
      desktopComputer
        ? `Connected desktop available: "${desktopComputer.name}" (ONLY use delegate_task with target: "computer" when the user explicitly asks to do something on their Mac/PC/computer; default all other tasks to target: "cloud").`
        : '',
      formatTvDevicesContext({
        tvDevices,
        hasTvControlTool: desktopCanControlTv || hasMcpTvTool,
      }),
      formatVaultMetadataContext(vaultItems),
      eeveeEmailContext,
      availableInputs.length > 0
        ? `Sealed secure inputs already provided by the user (pass via delegate_task inputNames or resume_task; raw values are never in chat): ${availableInputs.map((i) => i.name).join(', ')}.`
        : '',
      memorySeed.enabled && memorySeed.stableContext.trim() ? memorySeed.stableContext.trim() : '',
    ],
  });
  const systemInstruction = assemblePromptSections({
    staticSections: [staticSystemInstruction],
    semiStaticSections: [semiStaticSystemInstruction],
  });

  // Slim, globally identical prompt for light turns so every user shares one warm OpenAI cache
  // (no per-user semi-static context here; tvDevices and stable memory ride on the final turn for light calls).
  const lightSystemInstruction = assemblePromptSections({
    staticSections: [
      customSystemInstruction ?? EEVEE_LIGHT_CHAT_SYSTEM_INSTRUCTION,
      customSystemInstruction ? `You have only the tools listed in this request. For any other tool named above, call ${HAND_OVER_TOOL.name}.` : '',
    ],
  });

  // Speculative 1-round prefetch: when Decision 2 confidently identifies a standalone web/places lookup,
  // fetch it now and inject into the volatile final-turn context (after cache breakpoints) so the model
  // answers in 1 round instead of 2.
  const searchQueries: string[] = [];
  let prefetchedLookupContext = '';
  const prefetchKind = routeDecision.fastLane?.prefetchKind ?? 'none';
  const lastMsg = input.messages[input.messages.length - 1];
  const canSpeculativelyPrefetch =
    !input.chatgptAccessToken &&
    routeDecision.source === 'decision_model' &&
    (prefetchKind === 'web_fact' ||
      prefetchKind === 'web_live' ||
      prefetchKind === 'places' ||
      prefetchKind === 'travel_time') &&
    !(prefetchKind === 'web_live' && routeDecision.fastLane?.needsWeather && turnContext.weather) &&
    trailingUserCount === 1 &&
    latestUserQuery.length >= 3 &&
    latestUserQuery.length <= 140 &&
    !lastMsg?.attachments?.length &&
    Boolean(apiKey || env.EXA_API_KEY?.trim());

  if (canSpeculativelyPrefetch) {
    try {
      if (prefetchKind === 'travel_time') {
        const parsedTravel = parseTravelTimePrefetchQuery(latestUserQuery);
        if (parsedTravel && (parsedTravel.origin || location)) {
          const travelRes = await executePlacesTool(
            env,
            userId,
            'get_travel_time',
            {
              destination: parsedTravel.destination,
              ...(parsedTravel.origin ? { origin: parsedTravel.origin } : {}),
              mode: parsedTravel.mode,
              liveTraffic: parsedTravel.mode === 'driving',
            },
            {
              location,
              ...(apiKey ? { geminiApiKey: apiKey } : {}),
              model: LIGHT_UTILITY_MODEL,
              ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
            },
          );
          if (travelRes.ok === true) {
            prefetchedLookupContext = `Prefetched live travel time result for "${latestUserQuery}" (answer directly from this in one step without calling get_travel_time again unless the user asks for another route/mode; attach the Google Maps link via attach_links):\n${JSON.stringify(travelRes).slice(0, 2_400)}`;
          }
        }
      } else if (prefetchKind === 'places') {
        const wantOpenNow = /\b(open|abiert[oa]s?|right now|ahora|ahorita)\b/i.test(latestUserQuery);
        const placesRes = await executePlacesTool(
          env,
          userId,
          'find_places',
          { query: latestUserQuery, openNow: wantOpenNow, limit: 4 },
          {
            location,
            ...(apiKey ? { geminiApiKey: apiKey } : {}),
            model: LIGHT_UTILITY_MODEL,
            ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          },
        );
        if (placesRes.ok === true) {
          prefetchedLookupContext = `Prefetched nearby places result for "${latestUserQuery}" (answer directly from this in one step without calling find_places again unless the user asks for something else; attach Google Maps link(s) via attach_links for the place(s) you recommend):\n${JSON.stringify(placesRes).slice(0, 2_800)}`;
        }
      } else {
        const exaApiKey = env.EXA_API_KEY?.trim() || undefined;
        const searchRes = await runEdgeWebSearch(apiKey ?? '', latestUserQuery, {
          model: LIGHT_UTILITY_MODEL,
          fallbackModel: standardAgentModel(),
          fresh: prefetchKind === 'web_live',
          timeoutMs: 3_000,
          ...(location ? { location } : {}),
          ...(exaApiKey ? { exaApiKey } : {}),
          ...(env.DB ? { db: env.DB } : {}),
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        });
        if (!searchRes.error && typeof searchRes.summary === 'string' && searchRes.summary !== 'No results found.') {
          searchQueries.push(latestUserQuery);
          const boundedPrefetch = {
            query: typeof searchRes.query === 'string' ? searchRes.query : latestUserQuery,
            ...(typeof searchRes.asOf === 'string' ? { asOf: searchRes.asOf } : {}),
            summary: searchRes.summary.slice(0, 2_400),
            ...(Array.isArray(searchRes.sources) && searchRes.sources.length > 0
              ? { sources: searchRes.sources.slice(0, 6) }
              : {}),
          };
          prefetchedLookupContext = `Prefetched web search result for "${latestUserQuery}" (covers only what appears in these snippets: answer directly in one step if this fully answers the user, and NEVER assert, deny, or correct facts about any other product, plan, or premise not covered here from memory — either call web_search to verify it first or stick strictly to what these snippets show):\n${JSON.stringify(boundedPrefetch)}`;
        }
      }
    } catch {
      // Non-fatal: model still has the tool and can call it normally.
    }
  }

  // Volatile per-turn context is attached to the final user turn instead of systemInstruction
  // so changing timestamps, message IDs, or active tasks never bust the cached conversation prefix.
  const volatileTurnContext = assemblePromptSections({
    staticSections: [],
    volatileSections: [
      timeContext,
      ambientContext,
      prefetchedLookupContext,
      planAwarenessContext,
      taskSetupContext,
      formatDesktopContextHint(input.desktopContext),
      memorySeed.enabled && memorySeed.dynamicContext.trim() ? memorySeed.dynamicContext.trim() : '',
      crossChannelContinuity,
      passiveWorldContext,
      recentInboundEmailsContext,
      activeWatchesHint,
      recentProactiveHint,
      leadingModelTurns.length > 0
        ? `Recent message you just sent the user (they are replying directly to this):\n${leadingModelTurns.join('\n')}`
        : '',
      recentMessageIdsHint,
      formatRecentInputRequestsContext(recentInputRequests),
      formatActiveTasksContext(runningTasks, runtimeByTask),
      formatRecentCompletedTasksContext(recentCompletedTasks),
      trailingUserCount > 1 && latestUserQuery
        ? `Important: there are ${trailingUserCount} consecutive user messages at the end of this chat (older ones may have been answered by an inline card or superseded). Focus on the user's LATEST message ("${latestUserQuery.replace(/\s+/g, ' ').slice(0, 180)}") and act on it directly instead of circling back to older topics.`
        : '',
    ],
  });

  // Build unified function declarations: web_search, delegate_task, pause/resume/cancel, secure inputs, confirmation, memory, Cloud MCP.
  const declarations: GeminiFunctionDeclaration[] = [
    {
      name: 'web_search',
      description:
        'Search the live web for current facts, news, docs, product plans, pricing, features, weather, or places. Also call this before contradicting or commenting on another product or plan the user mentioned if earlier search snippets did not cover it.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Concise, neutral web search query focused on one topic or product (avoid stuffing unrelated products or baking an assumed answer into the query).',
          },
        },
        required: ['query'],
      }),
    },
    {
      name: 'request_secure_input',
      description:
        'Show a secure inline form in chat to collect sensitive info (password, login, payment card, API key, or one-time code) without raw values ever entering chat history or model context. Sealed values can then be passed directly into delegate_task. STRICT: ONE service per card and ONE specific credential per field — NEVER combine two services in one input (e.g. never "GitHub or Google password" or "Needed to sign in to GitHub and S2"). Always name the single service in title (e.g. "Google"), put the account/email in description (e.g. "jimenezzr.05@gmail.com"), and include the service https:// url on the field so the card renders its real logo. NEVER for things that are not secret (email or phone alone, name, address, CAPTCHA letters): ask for those in a normal message.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Single service name or card heading, 1 to 3 words, e.g. "Google", "GitHub", or "Billing card". Never combine two services.' },
          description: { type: 'string', description: 'Specific account/email or short reason (at most 8 words), e.g. "jimenezzr.05@gmail.com".' },
          fields: {
            type: 'array',
            description: '1 to 8 fields to collect for this single service.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Identifier for {{secret:NAME}}, e.g. google_password.' },
                label: { type: 'string', description: 'Human label for ONE specific credential, e.g. "Password" (never "GitHub or Google password").' },
                kind: { type: 'string', enum: ['text', 'email', 'secret', 'otp'] },
                description: { type: 'string', description: 'Short placeholder hint for that single service, e.g. "Google password".' },
                url: { type: 'string', description: 'Service https:// URL (e.g. "https://accounts.google.com") for logo display and link.' },
                optional: { type: 'boolean' },
              },
              required: ['name', 'label', 'kind'],
            },
          },
          link: {
            type: 'object',
            description: 'Optional https:// button link on the card.',
            properties: {
              label: { type: 'string' },
              url: { type: 'string' },
            },
            required: ['label', 'url'],
          },
          taskId: { type: 'string', description: 'Optional paused task ID to resume automatically once answered.' },
        },
        required: ['title', 'fields'],
      }),
    },
    {
      name: 'request_payment_approval',
      description:
        'Show a standardized inline payment approval invoice card in chat so the user can review the breakdown, pick a saved Vault card (without raw card digits ever entering chat or the worker), and click Pay/Book/Order. Pass only relevant invoice rows in items (omit zero/free filler). If tied to an existing background task, pass taskId so approving automatically wakes that task on the checkout page with sealed card refs unlocked.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          merchant: { type: 'string', description: 'Merchant or provider name, e.g. "United Airlines" or "Cinemex Manacar".' },
          merchantUrl: { type: 'string', description: 'Optional https:// merchant website URL for displaying their logo.' },
          description: { type: 'string', description: 'Short subtitle under merchant (e.g. "SFO 8:05 AM → 4:41 PM EWR" or "Sala 3 · 9:45 PM").' },
          metaLabel: { type: 'string', description: 'Optional right-aligned header label (e.g. "Thu Nov 12" or "Tonight").' },
          metaSublabel: { type: 'string', description: 'Optional secondary right-aligned header label (e.g. "Nonstop" or "Premium").' },
          items: {
            type: 'array',
            description: 'Relevant 2-column invoice rows (1 to 8). Omit free/zero/irrelevant rows.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'Left column label, e.g. "3 × Adult ticket" or "Estimated tax".' },
                value: { type: 'string', description: 'Right column value, e.g. "$363.00" or "F5, F6, F7".' },
                muted: { type: 'boolean', description: 'Set true for tax/fee/subtotal lines separated by a hairline.' },
              },
              required: ['label', 'value'],
            },
          },
          amount: { type: 'string', description: 'Exact formatted total to charge, e.g. "$363 MXN" or "$321.00".' },
          ctaVerb: { type: 'string', description: 'Primary action verb for the button (defaults to "Pay", e.g. "Pay", "Book", "Order", "Buy").' },
          cardName: { type: 'string', description: 'Optional preferred Vault card slug name to pre-select.' },
          taskId: { type: 'string', description: 'Optional existing task ID to resume automatically once approved.' },
        },
        required: ['merchant', 'amount', 'items'],
      }),
    },
    {
      name: 'dismiss_pending_request',
      description:
        'Dismiss a pending payment approval or secure input card in chat when the user says to cancel, skip, or dismiss it (e.g. "never mind, don\'t buy them", "dismiss that card"). Omit requestId to dismiss the most recent pending card.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          requestId: { type: 'string', description: 'Optional specific request ID to dismiss (defaults to latest pending request).' },
        },
      }),
    },
    {
      name: 'request_mcp_connection',
      description:
        'Show an inline MCP connection card in chat so the user can connect or sign in to a remote MCP server in one click. Pass presetId for a pre-configured service (gmail, google-calendar, google-drive, linear, notion, vercel, cloudflare, github, supabase, sentry, figma, stripe) OR provide name and https:// url to configure any custom remote MCP server for the user.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          presetId: {
            type: 'string',
            description: 'Pre-configured MCP server ID (e.g. "cloudflare", "linear", "github", "figma", "stripe", "notion", "vercel", "supabase", "sentry", "gmail", "google-calendar", "google-drive").',
          },
          name: { type: 'string', description: 'Display name of the MCP server (required for custom servers).' },
          url: { type: 'string', description: 'Remote https:// Streamable HTTP MCP server URL (required for custom servers).' },
          description: { type: 'string', description: 'Short 1-line summary of what this server provides.' },
          authMode: {
            type: 'string',
            enum: ['auto', 'oauth', 'token', 'none'],
            description: 'Auth mode (defaults to "auto" or the preset default).',
          },
          authHeaderName: { type: 'string', description: 'Optional header name when authMode is "token".' },
          oauthClientId: { type: 'string', description: 'Optional OAuth Client ID if required by the provider.' },
          oauthScopes: { type: 'string', description: 'Optional space-separated OAuth scopes.' },
        },
      }),
    },
    {
      name: 'delegate_task',
      description:
        'Hidden backend worker with a real browser and shell for: interactive/JS-rendered web pages that web_search cannot inspect (live seat maps, movie/concert/flight seat availability, real-time inventory/stock, reservation time slots, logged-in portals, whether a bill is paid or what is owed on a company or government site, exact shipped totals / checkout shipping & duty quotes, or actual direct store/product/buy pages on shopping or distributor sites like Amazon, MercadoLibre, Seeed Studio, Mouser, or DigiKey when web_search only returns docs, wikis, datasheets, or search pages), complex browser automation (opening support tickets, requesting refunds, cancelling subscriptions, filling forms, bookings, checkouts, deep research), coding, shell workflows, deploys, Vault/1Password credentialed web flows, or desktop GUI control via target="computer". Call this immediately when a page is interactive, needs a real store listing/exact shipped total, or when web_search hits a snag instead of punting to the user, asking "want me to check/pull X next?", or substituting docs/wiki/search-result URLs. NEVER use for quick factual lookups, weather/time, memory, countdown timers (set_timer/list_timers/cancel_timer), nearby places or live traffic ETA (find_places/get_travel_time), reminders (schedule_check_in), home/TV/music/lights control, or connected MCP reads/simple writes (email, calendar, docs, notes).',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          title: { type: 'string', description: TASK_TITLE_GUIDANCE },
          task: { type: 'string', description: 'Clear, self-contained instruction for the agent. Include what you already know that a form may ask for (phone number, full name, address, account numbers) so it never has to ask the user.' },
          target: {
            type: 'string',
            enum: ['auto', 'cloud', 'computer'],
            description: 'Default "cloud" / "auto" runs in the cloud. ONLY use "computer" when the user explicitly asks to run on their Mac/PC/computer.',
          },
          inputNames: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of secure input names already provided by the user to pass into this task.',
          },
          urgency: { type: 'string', enum: ['routine', 'urgent', 'context_only'] },
        },
        required: ['title', 'task'],
      }),
    },
    {
      name: 'pause_task',
      description: 'Cleanly halt/pause a running background task without losing its progress or sandbox state.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Task ID from list_tasks.' },
          message: { type: 'string', description: 'Optional note explaining why it is paused.' },
        },
        required: ['taskId'],
      }),
    },
    {
      name: 'resume_task',
      description:
        'Re-wake and continue an existing paused, recently completed, or failed background task on its preserved session and browser page (instead of starting over with delegate_task). Use this whenever the user completes a paused action OR follows up on recent background work (e.g. "yes, buy F5-F7", "go ahead and book it", "check the 8pm show instead").',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Task ID from active/paused or recent background work context (or list_tasks).' },
          message: {
            type: 'string',
            description: 'The user\'s follow-up instruction or confirmation (e.g. "User wants to buy 3 adult tickets for F5, F6, F7 — go to checkout and request payment approval with their saved Vault card").',
          },
          inputNames: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional secure input names to attach when resuming.',
          },
        },
        required: ['taskId'],
      }),
    },
    {
      name: 'list_tasks',
      description:
        'Search, recall, or check the status and actual findings/results of past, paused, or currently running background work. Pass query to search historical work by keyword (title, description, or findings), taskId to fetch the full untruncated result and saved deliverables of a specific item, or omit both to list recent items with their results.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Optional keywords to search past work by title, description, or findings (e.g. "dune manacar", "contract", "flight").',
          },
          taskId: {
            type: 'string',
            description: 'Optional task ID to fetch the full untruncated result and saved artifacts for a single item.',
          },
          status: {
            type: 'string',
            enum: ['all', 'active', 'running', 'paused', 'completed', 'failed'],
            description: 'Optional status filter (defaults to all).',
          },
          limit: { type: 'integer', description: 'Max items to return (default 10, max 20).' },
        },
      }),
    },
    {
      name: 'send_task_attachment',
      description:
        'Send a saved PDF, ticket, receipt, QR image, or file artifact from a past task directly into chat as an attachment card or inline image, or its full written result as a document. The user has no other way to see tickets, receipts and images, so send one whenever it helps. Send the written result or a Markdown file only when the user asks for a document: otherwise answer from it in your message. Call list_tasks first if you need to find the taskId or artifactId.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Task ID from list_tasks.' },
          artifactId: { type: 'string', description: 'Optional specific artifact ID to send, or "report" for the full written result, only when the user asks for a document. If omitted, matches by titleQuery or sends the latest PDF/file/image artifact.' },
          titleQuery: { type: 'string', description: 'Optional keyword to match the artifact title (e.g. "ticket", "pdf", "receipt", "qr").' },
          caption: { type: 'string', description: 'Optional short caption to include with the attachment.' },
        },
        required: ['taskId'],
      }),
    },
    {
      name: 'cancel_task',
      description: 'Cancel a currently running or paused background task by id.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Task ID from list_tasks.' },
        },
        required: ['taskId'],
      }),
    },
    {
      name: 'reply_to_message',
      description:
        'Quote a specific earlier message above your response. Most responses need no quote: use this only when several topics are open and the user could not tell which message you are answering, such as circling back to an older question or picking one of several messages they sent in a row. Never use it when the user sent a single message and you are answering it, even if their message was itself a reply.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          message_id: {
            type: 'string',
            description: 'The ID of the earlier message from the recent message list to reply to.',
          },
        },
        required: ['message_id'],
      }),
    },
    {
      name: 'send_message',
      description:
        'Send a separate chat message right now before continuing. Use this when a reply naturally splits into 2 or 3 short texts like a friend hitting send twice, OR once before a write/multi-step MCP action (like creating a Stripe promo code, updating a doc, or chaining MCP calls) to send an ultra-short confirmation like "on it" right away while you work. Do not call this for a normal single message, a quick read-only lookup, delegate_task, a list, or a multi-paragraph answer — just reply normally for those. After calling send_message, send your next message as your normal reply, call send_message again if needed, or reply with [NO_REPLY] if you have nothing more to say.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: "The short message to send, strictly in the language of the user's latest message.",
          },
          reply_to_message_id: {
            type: 'string',
            description:
              'Optional ID of an earlier message to quote on this message, only when several topics are open and the user could not tell which message it answers.',
          },
        },
        required: ['text'],
      }),
    },
    {
      name: 'attach_links',
      description:
        'Attach 1 to 6 verified https:// links as rich preview cards directly below your chat message. Use this for real pages (articles, docs, store product pages) AND for Google Maps links whenever you recommend or mention a specific place, venue, store, restaurant, or street address (use mapsUrl from find_places/get_travel_time or https://www.google.com/maps/search/?api=1&query=<Place,+Address>, with the place name as title and the street address or neighborhood as description). NEVER attach wiki, datasheet, PDF, documentation, or shopping search-result URLs as a substitute when the user asked for a store/buy/product link or exact shipped price — call delegate_task instead so a real browser opens the store. Do NOT paste attached URLs or markdown links inline in your reply text.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          links: {
            type: 'array',
            description: 'Up to 6 real http(s) links to attach as preview cards.',
            items: {
              type: 'object',
              properties: {
                url: { type: 'string', description: 'Exact verified https:// URL (or Google Maps place/directions URL for a location).' },
                title: { type: 'string', description: 'Exact place name or page title matching what the user asked for, e.g. "Chedraui Selecto Plaza México" or "Cinemex Manacar showtimes".' },
                description: { type: 'string', description: 'Optional brief 1-line note such as street address/neighborhood for a place, or price/store for a product.' },
              },
              required: ['url', 'title'],
            },
          },
        },
        required: ['links'],
      }),
    },
    {
      name: 'send_email',
      description:
        'Send an email or reply to a received email from the user\'s Eevee address (<handle>@eevee.work). When sending to the user\'s own email address, send immediately. When sending to anyone else, first call with confirmed: false (or ask the user to confirm recipient, subject, and message), and ONLY pass confirmed: true after the user explicitly approves sending.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          to: {
            type: 'string',
            description: 'Recipient email address. Optional when replyToEmailId is provided.',
          },
          subject: {
            type: 'string',
            description: 'Email subject line. Optional when replyToEmailId is provided (defaults to "Re: ...").',
          },
          body: {
            type: 'string',
            description: 'Plain-text email body.',
          },
          replyToEmailId: {
            type: 'string',
            description: 'Optional inbound email ID (em_...) from recent received emails to thread via In-Reply-To and References.',
          },
          confirmed: {
            type: 'boolean',
            description: 'Set true ONLY after the user explicitly confirmed sending to an external recipient.',
          },
        },
        required: ['body'],
      }),
    },
    ...TIMER_REFLEX_TOOLS.map((tool) => ({
      name: tool.name!,
      description: tool.description ?? tool.name!,
      parameters: toGeminiRestSchema(tool.parameters),
    })),
    ...PLACES_REFLEX_TOOLS.map((tool) => ({
      name: tool.name!,
      description: tool.description ?? tool.name!,
      parameters: toGeminiRestSchema(tool.parameters),
    })),
    ...PROACTIVE_LIVE_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: toGeminiRestSchema(tool.parameters),
    })),
  ];

  const seenNames = new Set(declarations.map((d) => d.name));

  if (memorySeed.enabled) {
    for (const tool of MEMORY_LIVE_TOOLS) {
      const name = typeof tool.name === 'string' ? tool.name : '';
      if (!name || seenNames.has(name)) continue;
      seenNames.add(name);
      declarations.push({
        name,
        description: typeof tool.description === 'string' ? tool.description : name,
        parameters: toGeminiRestSchema(tool.parameters as Record<string, unknown> | undefined),
      });
    }
  }

  const desktopCanSetClipboard = input.desktopContext?.capabilities?.includes('set_clipboard') === true;
  if (desktopCanSetClipboard && !seenNames.has(SET_CLIPBOARD_TOOL_NAME)) {
    seenNames.add(SET_CLIPBOARD_TOOL_NAME);
    declarations.push({
      name: SET_CLIPBOARD_TOOL_NAME,
      description: SET_CLIPBOARD_TOOL.description ?? SET_CLIPBOARD_TOOL_NAME,
      parameters: toGeminiRestSchema(SET_CLIPBOARD_TOOL.parameters),
    });
  }

  if (desktopCanControlTv && !seenNames.has(TV_CONTROL_TOOL_NAME)) {
    seenNames.add(TV_CONTROL_TOOL_NAME);
    declarations.push({
      name: TV_CONTROL_TOOL_NAME,
      description: TV_CONTROL_CHAT_TOOL.description ?? TV_CONTROL_TOOL_NAME,
      parameters: toGeminiRestSchema(TV_CONTROL_CHAT_TOOL.parameters),
    });
  }

  for (const decl of mcpToolset.declarations) {
    if (!decl.name || seenNames.has(decl.name)) continue;
    seenNames.add(decl.name);
    declarations.push({
      name: decl.name,
      description: decl.description || decl.name,
      parameters: toGeminiRestSchema(decl.parameters as Record<string, unknown> | undefined),
    });
  }

  const contents = buildMultimodalGeminiContents(input.messages);
  if (contents.length === 0) {
    return {
      ok: false,
      reply: '',
      modelUsed: model,
      thinkingLevel,
      searchQueries: [],
      startedTasks: [],
      inputRequests: [],
      mcpRequests: [],
      roundsUsed: 0,
      toolCallsUsed: 0,
      error: 'No valid user messages provided.',
    };
  }

  if (volatileTurnContext) {
    for (let i = contents.length - 1; i >= 0; i -= 1) {
      if (contents[i]!.role === 'user') {
        contents[i]!.parts.unshift({ text: `[Current context]\n${volatileTurnContext}\n[/Current context]` });
        break;
      }
    }
  }

  const startedTasks: StartedTaskNotice[] = [];
  const inputRequests: InputRequestView[] = [];
  const mcpRequests: McpConnectRequestView[] = [];
  const attachedLinks: ChatLinkAttachment[] = [];
  const sentMessages: SentChatMessage[] = [];
  let inLightTurn = false;
  const MAX_SENT_MESSAGES_PER_TURN = 3;
  let selectedReplyTo: ReplyTo | undefined;
  const resolveReplyTarget = async (messageId: string): Promise<ReplyTo | null> => {
    const fromHistory = input.messages.find((m) => m.id === messageId);
    if (fromHistory && fromHistory.text.trim()) {
      return (
        fromHistory.replyTo ??
        toReplyTo({
          id: messageId,
          role: fromHistory.role === 'model' ? 'assistant' : 'user',
          text: fromHistory.text,
        })
      );
    }
    try {
      const row = await env.DB.prepare(
        'select id, role, text, meta_json as metaJson from chat_messages where id = ? and user_id = ? limit 1',
      )
        .bind(messageId, userId)
        .first<{ id: string; role: string; text: string; metaJson: string | null }>();
      if (row && (row.role === 'user' || row.role === 'assistant') && row.text.trim()) {
        let existingReplyTo: ReplyTo | undefined;
        if (row.metaJson) {
          try {
            existingReplyTo = parseReplyTo((JSON.parse(row.metaJson) as { replyTo?: unknown })?.replyTo);
          } catch {
            // Ignore malformed meta_json
          }
        }
        return existingReplyTo ?? toReplyTo({ id: row.id, role: row.role, text: row.text });
      }
    } catch {
      // Non-fatal in minimal test envs
    }
    return null;
  };
  const quoteMessage = (messageId: string, quote: ReplyTo) => {
    if (!replyNeedsQuote(input.messages, [messageId, quote.id])) {
      return { ok: true, quoted: false, note: 'No quote needed: your response already lands right under this message. Just answer.' };
    }
    selectedReplyTo = quote;
    return { ok: true, quoted: true, replyingTo: quote };
  };
  const clientActions: DesktopClientAction[] = [];
  const sessionId = input.sessionId?.trim() || 'web-chat';
  const useChatGpt = Boolean(input.chatgptAccessToken);
  const availableToolNames = declarations.map((d) => d.name);
  const toolNamesUsed = new Set<string>();
  let delegationRedirectedOnce = false;
  const questionedLinks = new Set<string>();
  const mcpExecutor = createMcpTurnExecutor(env, userId, {
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
  });

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      toolNamesUsed.add(name);
      if (name === SET_CLIPBOARD_TOOL_NAME && desktopCanSetClipboard) {
        const text = typeof args.text === 'string' ? args.text : '';
        if (!text.trim()) return { error: 'text is required' };
        clientActions.push({ type: 'set_clipboard', text: text.slice(0, MAX_SET_CLIPBOARD_CHARS) });
        return { ok: true, note: 'Copied to the user\'s clipboard on their computer. Confirm in a few words.' };
      }

      if (name === TV_CONTROL_TOOL_NAME && desktopCanControlTv) {
        const validated = validateTvControlClientAction(args);
        if (!validated.ok) return { error: validated.error };
        clientActions.push(validated.action);
        return {
          ok: true,
          action: validated.action.action,
          note: 'Dispatched to the user\'s paired LG TV via their desktop app. Confirm briefly.',
        };
      }

      if (name === 'web_search') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) return { error: 'query is required' };
        const exaApiKey = env.EXA_API_KEY?.trim() || undefined;
        if (!apiKey && !exaApiKey) {
          if (!searchQueries.includes(query)) searchQueries.push(query);
          return { error: 'web_search is handled natively by ChatGPT.' };
        }
        if (!searchQueries.includes(query)) {
          if (searchQueries.length >= MAX_WEB_SEARCHES_PER_TURN) {
            return {
              error:
                'Search limit reached for this message. Answer now from the results you already have and say what is uncertain, or use delegate_task if it truly needs deeper research.',
            };
          }
          searchQueries.push(query);
        }
        return runEdgeWebSearch(apiKey ?? '', query, {
          model: LIGHT_UTILITY_MODEL,
          fallbackModel: standardAgentModel(),
          ...(location ? { location } : {}),
          ...(exaApiKey ? { exaApiKey } : {}),
          ...(env.DB ? { db: env.DB } : {}),
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        });
      }

      if (name === 'request_secure_input') {
        try {
          const req = await createInputRequest(env, userId, {
            title: typeof args.title === 'string' ? args.title : '',
            description: typeof args.description === 'string' ? args.description : null,
            fields: args.fields,
            link: args.link,
            taskId: typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : null,
            sessionId,
          });
          inputRequests.push(req);
          await broadcastInputRequestUpdated(env, userId, req);
          return {
            ok: true,
            requestId: req.id,
            status: req.status,
            refs: req.fields.map((f) => secretRef(f.name)),
            note: 'A secure input form is now displayed inline in chat. It already says what is needed and why, so do not repeat any of that: reply with 6 words or fewer (e.g. "need your login for this").',
          };
        } catch (err) {
          return {
            error: err instanceof InputError ? err.message : err instanceof Error ? err.message : 'Invalid secure input request.',
          };
        }
      }

      if (name === 'request_payment_approval') {
        try {
          const req = await createPaymentApprovalRequest(env, userId, {
            merchant: typeof args.merchant === 'string' ? args.merchant : '',
            merchantUrl: typeof args.merchantUrl === 'string' ? args.merchantUrl : null,
            description: typeof args.description === 'string' ? args.description : null,
            metaLabel: typeof args.metaLabel === 'string' ? args.metaLabel : null,
            metaSublabel: typeof args.metaSublabel === 'string' ? args.metaSublabel : null,
            items: args.items,
            amount: typeof args.amount === 'string' ? args.amount : '',
            ctaVerb: typeof args.ctaVerb === 'string' ? args.ctaVerb : null,
            cardName: typeof args.cardName === 'string' ? args.cardName : null,
            taskId: typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : null,
            sessionId,
          });
          inputRequests.push(req);
          await broadcastInputRequestUpdated(env, userId, req);
          return {
            ok: true,
            requestId: req.id,
            status: req.status,
            merchant: req.payment?.merchant,
            amount: req.payment?.amount,
            hasSavedCards: (req.payment?.availableCards?.length ?? 0) > 0,
            note: 'A standardized payment approval card is now shown inline in chat. It already shows the merchant, amount and details, so do not repeat any of that: reply with 6 words or fewer (e.g. "ready when you are").',
          };
        } catch (err) {
          return {
            error: err instanceof InputError ? err.message : err instanceof Error ? err.message : 'Invalid payment approval request.',
          };
        }
      }

      if (name === 'dismiss_pending_request') {
        try {
          let targetId = typeof args.requestId === 'string' ? args.requestId.trim() : '';
          if (!targetId) {
            const pendingList = await listInputRequests(env, userId, { pendingOnly: true, limit: 1 });
            targetId = pendingList[0]?.id ?? '';
          }
          if (!targetId) {
            return { ok: false, error: 'No pending payment or input card to dismiss.' };
          }
          const res = await answerInputRequest(env, userId, targetId, { dismiss: true });
          await broadcastInputRequestUpdated(env, userId, res.request);
          return {
            ok: true,
            requestId: res.request.id,
            title: res.request.payment?.merchant ?? res.request.title,
            status: res.status,
          };
        } catch (err) {
          return {
            error: err instanceof InputError ? err.message : err instanceof Error ? err.message : 'Could not dismiss request.',
          };
        }
      }

      if (name === 'request_mcp_connection') {
        const rawPresetId = typeof args.presetId === 'string' ? args.presetId.trim() : '';
        const rawName = typeof args.name === 'string' ? args.name.trim().slice(0, 80) : '';
        const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
        const rawDescription = typeof args.description === 'string' ? args.description.trim().slice(0, 160) : '';
        const rawAuthMode =
          args.authMode === 'auto' || args.authMode === 'oauth' || args.authMode === 'token' || args.authMode === 'none'
            ? (args.authMode as McpAuthMode)
            : undefined;
        const rawAuthHeaderName = typeof args.authHeaderName === 'string' ? args.authHeaderName.trim().slice(0, 80) : '';
        const rawOAuthClientId = typeof args.oauthClientId === 'string' ? args.oauthClientId.trim().slice(0, 200) : '';
        const rawOAuthScopes = typeof args.oauthScopes === 'string' ? args.oauthScopes.trim().slice(0, 400) : '';

        const existingConns = await listMcpConnections(env, userId).catch(() => []);
        const preset = findRecommendedMcp({ presetId: rawPresetId, url: rawUrl, name: rawName });
        const matchedByName =
          !preset && !rawUrl && rawName
            ? existingConns.find((c) => c.name.toLowerCase() === rawName.toLowerCase())
            : undefined;

        const resolvedName = rawName || preset?.name || matchedByName?.name || '';
        const resolvedUrl = rawUrl || preset?.url || matchedByName?.url || '';
        if (!resolvedName || !resolvedUrl) {
          return {
            error: 'Provide a presetId (e.g. "cloudflare", "linear") or both name and https:// url for a custom MCP server.',
          };
        }
        if (!isAllowedRemoteUrl(resolvedUrl, env.DEV === '1')) {
          return { error: 'MCP server URL must start with https://' };
        }

        const normUrl = normalizeMcpUrl(resolvedUrl);
        const existing =
          existingConns.find((c) => normalizeMcpUrl(c.url) === normUrl) ??
          existingConns.find((c) => c.name.toLowerCase() === resolvedName.toLowerCase());

        if (existing && existing.enabled && existing.state === 'connected') {
          return {
            ok: true,
            alreadyConnected: true,
            name: existing.name,
            toolCount: existing.tools.filter((t) => t.enabled).length,
            note: `${existing.name} is already connected and ready to use.`,
          };
        }

        const req: McpConnectRequestView = {
          id: `mcp-req-${crypto.randomUUID()}`,
          ...(preset ? { presetId: preset.id } : {}),
          ...(existing ? { connectionId: existing.id } : {}),
          name: existing?.name || resolvedName,
          url: existing?.url || resolvedUrl,
          ...(rawDescription || preset?.description
            ? { description: rawDescription || preset?.description }
            : {}),
          ...(preset?.faviconUrl ? { faviconUrl: preset.faviconUrl } : {}),
          authMode: rawAuthMode ?? existing?.authMode ?? preset?.authMode ?? 'auto',
          ...(rawAuthHeaderName || existing?.authHeaderName
            ? { authHeaderName: rawAuthHeaderName || existing?.authHeaderName }
            : {}),
          ...(rawOAuthClientId || existing?.oauthClientId
            ? { oauthClientId: rawOAuthClientId || existing?.oauthClientId }
            : {}),
          ...(rawOAuthScopes || existing?.oauthScopes
            ? { oauthScopes: rawOAuthScopes || existing?.oauthScopes }
            : {}),
          ...(preset?.requiresOAuthClient && !rawOAuthClientId && !existing?.oauthClientId
            ? { requiresOAuthClient: true }
            : {}),
          createdAt: Date.now(),
        };

        mcpRequests.push(req);
        await postMcpConnectCard(env, userId, req);
        return {
          ok: true,
          requestId: req.id,
          name: req.name,
          url: req.url,
          alreadyConfigured: Boolean(existing),
          note: 'An inline MCP connection card is now shown in chat. Briefly ask the user to click Connect/Sign in on the card, and let them know you can continue once connected.',
        };
      }

      if (name === 'reply_to_message') {
        const messageId = typeof args.message_id === 'string' ? args.message_id.trim() : '';
        if (!messageId) return { error: 'message_id is required' };
        const resolved = await resolveReplyTarget(messageId);
        if (resolved) return quoteMessage(messageId, resolved);
        return { error: `Message "${messageId}" was not found.` };
      }

      if (name === 'send_email') {
        const userRow = await env.DB.prepare('select "id" as id, "email" as email, "name" as name from "user" where "id" = ? limit 1')
          .bind(userId)
          .first<{ id: string; email: string; name: string }>()
          .catch(() => null);
        if (!userRow) {
          return { ok: false, error: 'Could not load user account for sending email.' };
        }
        return (await executeSendEeveeEmail(env, userRow, args)) as unknown as Record<string, unknown>;
      }

      if (name === 'send_message') {
        const rawText = typeof args.text === 'string' ? args.text : '';
        const cleaned = dropCannedLines(stripChatMarkdown(rawText, { preserveLinks: true })).trim();
        if (!cleaned) return { error: 'text is required' };
        if (sentMessages.length >= MAX_SENT_MESSAGES_PER_TURN) {
          return {
            ok: false,
            error: `Message limit (${MAX_SENT_MESSAGES_PER_TURN}) reached for this turn. Put anything remaining in your final reply, or reply with [NO_REPLY].`,
          };
        }
        const entry: SentChatMessage = { text: cleaned };
        const index = sentMessages.length;
        sentMessages.push(entry);
        const replyToId = typeof args.reply_to_message_id === 'string' ? args.reply_to_message_id.trim() : '';
        if (replyToId) {
          const resolved = await resolveReplyTarget(replyToId);
          if (resolved && replyNeedsQuote(input.messages, [replyToId, resolved.id])) {
            entry.replyTo = resolved;
          }
        }
        if (!inLightTurn && input.onSendMessage) {
          try {
            await input.onSendMessage(entry, index);
          } catch {}
        }
        return {
          ok: true,
          sentCount: sentMessages.length,
          note: "Sent as a separate message. Keep your next message in the same language as the user's latest message, call send_message again if needed, or reply with [NO_REPLY] if you are done.",
        };
      }

      if (name === 'attach_links') {
        const rawLinks = Array.isArray(args.links) ? args.links : [];
        const inputs = rawLinks
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
          .map((item) => ({
            url: typeof item.url === 'string' ? item.url : '',
            ...(typeof item.title === 'string' ? { title: item.title } : {}),
            ...(typeof item.description === 'string' ? { description: item.description } : {}),
          }))
          .filter((item) => item.url.trim().length > 0);
        if (inputs.length === 0) {
          return { error: 'links array with at least one https:// url is required.' };
        }
        const resolvedLinks = await resolveChatLinkAttachments(inputs, {
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        });
        if (resolvedLinks.length === 0) {
          return { error: 'No valid public http(s) URLs were provided.' };
        }
        // One link per page is questioned once: a translated title can be right, and the model may insist.
        const userText = input.messages.filter((m) => m.role === 'user').slice(-3).map((m) => m.text).join(' ');
        const wrongPages: Array<{ url: string; pageTitle: string; missing: string[] }> = [];
        const matchingLinks = resolvedLinks.filter((link) => {
          const key = link.url.toLowerCase();
          const claimed = inputs.length === 1 ? inputs[0] : inputs.find((i) => i.url.trim().toLowerCase() === key);
          const missing = claimed?.title ? wordsMissingFromPage(claimed.title, link, userText) : [];
          if (missing.length === 0 || questionedLinks.has(key)) return true;
          questionedLinks.add(key);
          wrongPages.push({ url: link.url, pageTitle: link.title, missing });
          return false;
        });
        const seen = new Set(attachedLinks.map((l) => l.url.toLowerCase()));
        const added: ChatLinkAttachment[] = [];
        for (const link of matchingLinks) {
          if (attachedLinks.length >= MAX_CHAT_LINKS) break;
          const key = link.url.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          attachedLinks.push(link);
          added.push(link);
        }
        const wrongPageNote = {
          notAttached: wrongPages,
          warning:
            'The notAttached pages do not mention what the user asked for, so they may be about another place or product. Find the right page, or answer without a link. Call attach_links again with the same url only if you are sure it is the right page.',
        };
        if (wrongPages.length > 0 && added.length === 0) return { ok: false, ...wrongPageNote };
        return {
          ok: true,
          ...(wrongPages.length > 0 ? wrongPageNote : {}),
          count: added.length,
          links: added.map((l) => ({ title: l.title, url: l.url, siteName: l.siteName ?? null })),
          note: 'Attached as link preview cards below your message. Do NOT paste these URLs or markdown links inline in your reply text.',
        };
      }

      if (name === 'delegate_task') {
        const description = typeof args.task === 'string' ? args.task.trim() : '';
        if (!description) return { error: 'task description is required' };
        const title = cleanTaskTitle(args.title, description);
        const rawTarget: 'auto' | 'cloud' | 'computer' =
          args.target === 'computer' ? 'computer' : args.target === 'cloud' ? 'cloud' : 'auto';
        const inputNames = Array.isArray(args.inputNames)
          ? args.inputNames.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : undefined;

        let taskRouteDecision: DelegatedTaskRouteDecision | null = null;
        // Single-pass Decision 2 pre-router ($0.10/1M input, $0 output, ~123ms, OpenAI `/v1/decisions` fallback):
        // evaluates inline redirect, zero-VM eligibility, multilingual skills, and VM lane together.
        if (
          (apiKey || openaiApiKey) &&
          rawTarget !== 'computer' &&
          (input.enableDecisionRouting ?? input.fetchImpl === undefined)
        ) {
          taskRouteDecision = await routeDelegatedTaskWithDecision({
            ...(apiKey ? { apiKey } : {}),
            ...(openaiApiKey ? { openaiApiKey } : {}),
            description,
            availableToolNames,
            target: rawTarget,
            inputNames,
            userId,
            ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          });
          if (!delegationRedirectedOnce && taskRouteDecision?.redirectInline) {
            delegationRedirectedOnce = true;
            return {
              ok: false,
              redirected: true,
              hint:
                taskRouteDecision.hint ??
                'This looks doable directly with your inline tools — try those first before starting background work.',
            };
          }
        }

        // Fall back to deterministic regex redirect only when Decision routing was disabled/unavailable.
        if (!delegationRedirectedOnce && !taskRouteDecision) {
          const guard = evaluateInlineDelegationRedirect({
            task: description,
            target: rawTarget,
            inputNames,
            availableToolNames,
          });
          if (guard.shouldRedirectInline) {
            delegationRedirectedOnce = true;
            return {
              ok: false,
              redirected: true,
              suggestedTools: guard.suggestedTools,
              hint: guard.hint,
            };
          }
        }

        // Zero-VM fast path: pure read-only web/info lookups & direct public URL reads run directly
        // on the Worker (~1-2s) without waking a Fly Machine. Anything needing Chrome, login,
        // screenshots, files, or returning uncertain falls through cleanly to the VM.
        if (
          rawTarget !== 'computer' &&
          (!inputNames || inputNames.length === 0) &&
          (env.EXA_API_KEY?.trim() || /https?:\/\//i.test(description))
        ) {
          const fastOpenAiKey = openaiApiKey ?? (await resolveOpenAiApiKey(env, userId).catch(() => undefined));
          const fastRes = await runZeroVmLookup({
            description,
            target: rawTarget,
            inputNames,
            exaApiKey: env.EXA_API_KEY,
            openAiApiKey: fastOpenAiKey,
            ...(apiKey ? { geminiApiKey: apiKey } : {}),
            ...(taskRouteDecision
              ? {
                  decisionRoute: {
                    eligible: taskRouteDecision.zeroVmEligible,
                    complexity: taskRouteDecision.zeroVmComplexity,
                    vmProb: taskRouteDecision.vmProb,
                  },
                }
              : {}),
            userId,
            ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          }).catch(() => null);
          if (fastRes?.ok) {
            return {
              ok: true,
              fastPath: true,
              answer: fastRes.answer,
              sources: fastRes.sources,
              model: fastRes.model,
              latencyMs: fastRes.latencyMs,
              note: 'Answered directly via zero-VM read-only lookup without starting a background machine. Reply concisely with the answer; attach any genuinely useful sources via attach_links.',
            };
          }
        }

        ackFilter?.taskRequested();
        const requestedTarget: 'cloud' | 'computer' = rawTarget === 'computer' ? 'computer' : 'cloud';
        const computerId = requestedTarget === 'computer' ? desktopComputer?.id : undefined;
        const taskRouteHint = taskRouteDecision ? toHostedTaskRouteHint(taskRouteDecision) : undefined;

        const taskStub = env.TASKS.get(env.TASKS.idFromName(`user:${userId}`));
        const taskRes = await taskStub.fetch('https://task-coordinator/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            userId,
            description,
            ...(title ? { title } : {}),
            target: requestedTarget,
            ...(computerId ? { computerId } : {}),
            ...(inputNames && inputNames.length > 0 ? { inputNames } : {}),
            ...(taskRouteHint ? { taskRoute: taskRouteHint } : {}),
            ...(input.serverOrigin ? { serverOrigin: input.serverOrigin } : {}),
            sessionId,
            urgency:
              args.urgency === 'urgent' || args.urgency === 'context_only' ? args.urgency : 'routine',
          }),
        });
        const data = (await taskRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (!taskRes.ok) {
          return {
            error: typeof data.message === 'string' ? data.message : 'Could not start agent work.',
            note: 'Nothing is running. Tell the user in one short line what is missing. Do not send a link or tell them to look themselves instead.',
          };
        }
        const taskId = typeof data.taskId === 'string' ? data.taskId : '';
        const status = typeof data.status === 'string' ? data.status : 'provisioning';
        if (taskId) {
          startedTasks.push({
            taskId,
            ...(title ? { title } : {}),
            description,
            target: requestedTarget,
            status,
          });
        }
        return {
          ok: true,
          taskId,
          status,
          inputNames: Array.isArray(data.inputNames) ? data.inputNames : [],
          note: 'Started. The chat already shows this work live with its title, so do not announce it. If the user asked nothing else, reply with exactly [NO_REPLY]. Otherwise answer only the other things, without mentioning this one.',
        };
      }

      if (name === 'pause_task') {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        if (!taskId) return { error: 'taskId is required' };
        const taskStub = env.TASKS.get(env.TASKS.idFromName(`user:${userId}`));
        const res = await taskStub.fetch('https://task-coordinator/pause', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            userId,
            taskId,
            kind: 'user',
            message: typeof args.message === 'string' && args.message.trim() ? args.message.trim() : undefined,
            notify: false,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return { ok: res.ok, ...data };
      }

      if (name === 'resume_task') {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        if (!taskId) return { error: 'taskId is required' };
        const inputNames = Array.isArray(args.inputNames)
          ? args.inputNames.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : undefined;
        const taskStub = env.TASKS.get(env.TASKS.idFromName(`user:${userId}`));
        const res = await taskStub.fetch('https://task-coordinator/resume', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            userId,
            taskId,
            ...(typeof args.message === 'string' && args.message.trim() ? { message: args.message.trim() } : {}),
            ...(inputNames && inputNames.length > 0 ? { inputNames } : {}),
            ...(input.serverOrigin ? { serverOrigin: input.serverOrigin } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return {
          ok: res.ok,
          ...data,
          note: res.ok
            ? 'Task resumed from its preserved state. Send a brief natural reply (e.g. "got it, picking up right where I left off").'
            : undefined,
        };
      }

      if (name === 'list_tasks') {
        return searchUserTasks(env, userId, {
          query: args.query,
          taskId: args.taskId,
          status: args.status,
          limit: args.limit,
        });
      }

      if (name === 'send_task_attachment') {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        if (!taskId) return { error: 'taskId is required' };
        const caption = typeof args.caption === 'string' ? args.caption.trim() : '';
        const artifactId = typeof args.artifactId === 'string' ? args.artifactId.trim() : '';
        if (artifactId === 'report') {
          const report = await saveTaskReport(env, userId, taskId).catch(() => null);
          if (!report) return { error: 'That work has no written result to send.' };
          await postEeveeChatMessage(env, userId, caption, { files: [report] });
          return { ok: true, sent: { id: report.id, title: report.title, kind: 'doc', mimeType: report.mimeType } };
        }
        const artifacts = await listTaskArtifacts(env, userId, taskId).catch(() => []);
        if (artifacts.length === 0) {
          return { error: 'No artifacts found for that task.' };
        }
        const titleQuery = typeof args.titleQuery === 'string' ? args.titleQuery.trim().toLowerCase() : '';
        const chosen =
          (artifactId ? artifacts.find((a) => a.id === artifactId) : undefined) ??
          (titleQuery ? artifacts.find((a) => a.title.toLowerCase().includes(titleQuery)) : undefined) ??
          [...artifacts].reverse().find((a) => !a.screen && (a.kind === 'file' || a.mimeType === 'application/pdf' || a.kind === 'image')) ??
          artifacts[artifacts.length - 1];
        if (!chosen) return { error: 'No matching attachment found.' };
        if (chosen.kind === 'image') {
          await postEeveeChatMessage(env, userId, caption, {
            images: [
              {
                id: chosen.id,
                title: chosen.title,
                ...(chosen.mimeType ? { mimeType: chosen.mimeType } : {}),
                taskId,
                artifactId: chosen.id,
              },
            ],
          });
        } else {
          await postEeveeChatMessage(env, userId, caption, {
            files: [artifactChatFile(chosen)],
          });
        }
        return {
          ok: true,
          sent: { id: chosen.id, title: chosen.title, kind: chosen.kind, mimeType: chosen.mimeType ?? null },
        };
      }

      if (name === 'cancel_task') {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        if (!taskId) return { error: 'taskId is required' };
        const taskStub = env.TASKS.get(env.TASKS.idFromName(`user:${userId}`));
        const res = await taskStub.fetch('https://task-coordinator/cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userId, taskId }),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return { ok: res.ok, ...data };
      }

      if (isTimerReflexToolName(name)) {
        return executeServerTimerTool(env, userId, name, args);
      }

      if (isPlacesReflexToolName(name)) {
        return executePlacesTool(env, userId, name, args, {
          location,
          ...(apiKey ? { geminiApiKey: apiKey } : {}),
          model: LIGHT_UTILITY_MODEL,
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        });
      }

      if (isCheckInToolName(name)) {
        return executeCheckInTool(env, userId, name, args);
      }

      if (isMemoryToolName(name)) {
        const outcome = await executeMemoryTool(memoryEngine, name, args, sessionId);
        const resObj =
          typeof outcome.result === 'object' && outcome.result !== null && !Array.isArray(outcome.result)
            ? (outcome.result as Record<string, unknown>)
            : { result: outcome.result };
        return outcome.isError ? { error: 'Memory tool error', ...resObj } : resObj;
      }

      const mcpResult = await mcpExecutor.callTool(name, args);
      if (mcpResult !== null) {
        const payload =
          typeof mcpResult.result === 'object' && mcpResult.result !== null && !Array.isArray(mcpResult.result)
            ? (mcpResult.result as Record<string, unknown>)
            : { result: mcpResult.result };
        return mcpResult.isError ? { isError: true, ...payload } : payload;
      }

      return { error: `Unknown tool: ${name}` };
  };

  const markdownCleaner = input.onTextDelta ? new StreamingMarkdownCleaner() : null;
  const ackFilter = input.onTextDelta
    ? new TaskAckFilter((rawDelta) => {
        const cleaned = markdownCleaner!.push(rawDelta);
        if (cleaned) input.onTextDelta!(cleaned);
      })
    : null;
  const emitStreamDelta = ackFilter ? (rawDelta: string) => ackFilter.push(rawDelta) : undefined;
  const visibleReply = (raw: string) => {
    if (isNoReplySentinel(raw)) return '';
    return dropCannedLines(stripChatMarkdown(startedTasks.length > 0 ? withoutTaskAck(raw) : raw, { preserveLinks: true }));
  };

  const flushStreamCleaner = () => {
    ackFilter?.flush(startedTasks.length > 0);
    if (markdownCleaner && input.onTextDelta) {
      const tail = markdownCleaner.flush();
      if (tail) input.onTextDelta(tail);
    }
  };

  const schedulePostTurnTasks = (cleanReply: string, effectiveChatGptModel?: string) => {
    if (!input.waitUntil) return;
    const bgTasks: Promise<unknown>[] = [];
    if (latestUserQuery) {
      bgTasks.push(
        captureObviousEntitiesFromTurn(env.DB, userId, latestUserQuery, toolNamesUsed).catch(() => {}),
      );
    }
    if (cleanReply.trim()) {
      const replyAt = Date.now();
      const consolidationTurns: SessionTranscriptTurn[] = [
        ...input.messages
          .slice(-24)
          .filter((m) => typeof m.text === 'string' && m.text.trim() !== '')
          .map((m) => ({
            source: (m.role === 'model' ? 'model' : 'user') as 'user' | 'model',
            text: m.text.trim(),
            ...(typeof m.createdAt === 'number' && Number.isFinite(m.createdAt) ? { at: m.createdAt } : {}),
          })),
        { source: 'model', text: cleanReply.trim(), at: replyAt },
      ];
      bgTasks.push(
        maybeConsolidateChatTurns({
          db: env.DB,
          userId,
          channel: 'chat',
          turns: consolidationTurns,
          ...(apiKey ? { apiKey } : {}),
          ...(env.OPENAI_API_KEY?.trim() ? { openaiApiKey: env.OPENAI_API_KEY.trim() } : {}),
          ...(input.chatgptAccessToken ? { chatgptAccessToken: input.chatgptAccessToken } : {}),
          ...(effectiveChatGptModel
            ? { chatgptModel: effectiveChatGptModel }
            : input.chatgptModel
              ? { chatgptModel: input.chatgptModel }
              : {}),
          ...(env.MEMORY_MODEL?.trim() ? { model: env.MEMORY_MODEL.trim() } : {}),
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        }).catch(() => {}),
      );
    }
    if (bgTasks.length > 0) {
      input.waitUntil(Promise.all(bgTasks));
    }
  };

  const buildTurnMessages = (cleanReply: string): SentChatMessage[] => {
    const out: SentChatMessage[] = [...sentMessages];
    if (cleanReply.trim()) {
      out.push({
        text: cleanReply,
        ...(selectedReplyTo ? { replyTo: selectedReplyTo } : {}),
      });
    }
    return out;
  };

  try {
    if (useChatGpt && input.chatgptAccessToken) {
      const cgModel = input.chatgptModel?.trim() || env.CHATGPT_MODEL?.trim() || DEFAULT_CHATGPT_MODEL;
      const cgResult = await runChatGptResponsesTurn({
        accessToken: input.chatgptAccessToken,
        model: cgModel,
        thinkingLevel,
        systemInstruction,
        contents,
        functionDeclarations: declarations,
        executeTool,
        ...(emitStreamDelta ? { onTextDelta: emitStreamDelta } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      });
      flushStreamCleaner();
      const cleanCgReply = visibleReply(cgResult.reply);
      const turnMessages = buildTurnMessages(cleanCgReply);
      if (cgResult.ok) {
        schedulePostTurnTasks(turnMessages.map((m) => m.text).join('\n\n'), cgModel);
      }
      for (const q of cgResult.searchQueries) {
        if (!searchQueries.includes(q)) searchQueries.push(q);
      }
      return {
        ok: cgResult.ok,
        reply: cleanCgReply,
        ...(turnMessages.length > 0 ? { messages: turnMessages } : {}),
        modelUsed: cgResult.modelUsed,
        thinkingLevel,
        searchQueries,
        startedTasks,
        inputRequests,
        mcpRequests,
        ...(selectedReplyTo ? { replyTo: selectedReplyTo } : {}),
        ...(attachedLinks.length > 0 ? { links: attachedLinks } : {}),
        ...(clientActions.length > 0 ? { clientActions } : {}),
        roundsUsed: cgResult.roundsUsed,
        toolCallsUsed: cgResult.toolCallsUsed,
        ...(cgResult.error ? { error: cgResult.error } : {}),
      };
    }

    if (!apiKey) {
      return {
        ok: false,
        reply: '',
        modelUsed: model,
        thinkingLevel,
        searchQueries: [],
        startedTasks: [],
        inputRequests: [],
        mcpRequests: [],
        roundsUsed: 0,
        toolCallsUsed: 0,
        error: 'Hosted chat is temporarily unavailable on this server. Try again in a moment.',
      };
    }

    let chatStartedAt = Date.now();
    const runTurn = (
      turnContents: GeminiContent[],
      extra: Pick<
        Parameters<typeof runEdgeChatTurn>[0],
        'onTextDelta' | 'onTypingChange' | 'canRunTool' | 'maxRounds' | 'timeoutMs' | 'answerByMs' | 'promptCacheKey' | 'promptCacheTtl' | 'cacheControlOff'
      > &
        Partial<Pick<Parameters<typeof runEdgeChatTurn>[0], 'systemInstruction' | 'semiStaticSystemInstruction' | 'functionDeclarations'>>,
      runTool = executeTool,
    ) =>
      runEdgeChatTurn({
        apiKey,
        ...(openaiApiKey ? { openaiApiKey } : {}),
        ...(anthropicApiKey ? { anthropicApiKey } : {}),
        model,
        thinkingLevel,
        fallbackModel:
          model === LIGHT_CHAT_MODEL
            ? LIGHT_UTILITY_MODEL
            : model === ROUTINE_TOOLS_CHAT_MODEL
              ? openaiApiKey
                ? STANDARD_CHAT_MODEL
                : DEFAULT_EDGE_CHAT_MODEL
              : model === DEFAULT_EDGE_CHAT_MODEL
                ? FALLBACK_EDGE_CHAT_MODEL
                : DEFAULT_EDGE_CHAT_MODEL,
        systemInstruction: staticSystemInstruction,
        ...(semiStaticSystemInstruction ? { semiStaticSystemInstruction } : {}),
        contents: turnContents,
        functionDeclarations: declarations,
        promptCacheKey: `user:${userId}:chat`,
        // 12h TTL on the static prefix (moving conversation history overrides to 30m in edge-adapter)
        // and keeps the global light prefix (`eevee:light:v1:*`) warm across all users all day.
        promptCacheTtl: '12h',
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        executeTool: runTool,
        toolTimeouts: TOOL_TIMEOUT_OVERRIDES_MS,
        onToolTimeout: formatChatToolTimeout,
        ...extra,
      });

    let result: Awaited<ReturnType<typeof runEdgeChatTurn>> | undefined;
    let finalContents = contents;
    if (routeDecision.tier === 'simple' && routeDecision.source === 'decision_model') {
      // Light turn: nothing is streamed until the reply is known to be good, so a redo is never seen.
      const done: string[] = [];
      const lightDecls = [...declarations.filter((d) => LIGHT_TURN_TOOLS.has(d.name)), HAND_OVER_TOOL];
      const lightToolSet = new Set(lightDecls.map((d) => d.name));
      // Global cache key across users sharing the same capability bitmask (custom prompts stay per-user).
      const lightCacheKey = customSystemInstruction
        ? `user:${userId}:light`
        : `eevee:light:v1:${lightToolSet.has('recall_memory') ? 'm' : ''}${lightToolSet.has(TV_CONTROL_TOOL_NAME) ? 't' : ''}${lightToolSet.has(SET_CLIPBOARD_TOOL_NAME) ? 'c' : ''}`;
      const lightPerUserContext = [
        formatTvDevicesContext({
          tvDevices,
          hasTvControlTool: desktopCanControlTv || hasMcpTvTool,
        }),
        memorySeed.enabled && memorySeed.stableContext.trim() ? memorySeed.stableContext.trim() : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      const lightContents: GeminiContent[] =
        lightPerUserContext && contents.length > 0
          ? [
              ...contents.slice(0, -1),
              {
                ...contents[contents.length - 1]!,
                parts: [{ text: lightPerUserContext }, ...contents[contents.length - 1]!.parts],
              },
            ]
          : contents;
      inLightTurn = true;
      const light = await runTurn(
        lightContents,
        {
          systemInstruction: lightSystemInstruction,
          semiStaticSystemInstruction: undefined,
          functionDeclarations: lightDecls,
          canRunTool: (name) => LIGHT_TURN_TOOLS.has(name),
          promptCacheKey: lightCacheKey,
          maxRounds: 4,
          timeoutMs: 12_000,
        },
        async (name, args) => {
          const outcome = await executeTool(name, args);
          done.push(`${name}(${JSON.stringify(args)}) -> ${JSON.stringify(outcome).slice(0, 2_000)}`);
          return outcome;
        },
      ).finally(() => {
        inLightTurn = false;
      });
      const good =
        light.ok &&
        ((!light.suppressed && light.reply.trim() !== '') || sentMessages.length > 0) &&
        (done.length > 0 ||
          Boolean(prefetchedLookupContext) ||
          (await isLightReplyGood({
            apiKey,
            ...(openaiApiKey ? { openaiApiKey } : {}),
            userId,
            messages: input.messages,
            reply: light.reply,
            ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          })));
      if (good) {
        result = light;
        if (light.reply) emitStreamDelta?.(light.reply);
      } else {
        sentMessages.length = 0;
        attachedLinks.length = 0;
        selectedReplyTo = undefined;
        // Logged on its own and left out of the turn's usage: the user does not pay for our second try.
        if (light.usage) {
          logLlmUsage({
            feature: 'chat_light_discarded',
            model: light.modelUsed,
            userId,
            usage: light.usage,
            latencyMs: Date.now() - chatStartedAt,
            rounds: light.roundsUsed,
            toolCalls: light.toolCallsUsed,
            meta: { reason: light.error ?? 'weak_reply' },
          });
        }
        chatStartedAt = Date.now();
        model = openaiApiKey ? STANDARD_CHAT_MODEL : standardAgentModel();
        thinkingLevel = 'low';
        if (done.length > 0) {
          const lastContent = contents[contents.length - 1]!;
          finalContents = [
            ...contents.slice(0, -1),
            {
              ...lastContent,
              parts: [
                ...lastContent.parts,
                { text: `[Already done for this message. Use these results, do not repeat them]\n${done.join('\n')}` },
              ],
            },
          ];
        }
      }
    }
    if (!result) {
      // Avoid Gemini 4's Jan 12, 2027 1.25x cache-write surcharge on one-off complex Helium escalations
      // when OpenAI handles everyday turns and no warm Helium prefix exists for this user.
      const disableOneOffHeliumCacheWrite =
        Boolean(openaiApiKey) &&
        model === DEFAULT_EDGE_CHAT_MODEL &&
        proactiveCtx.warmRoute?.model !== DEFAULT_EDGE_CHAT_MODEL;
      result = await runTurn(finalContents, {
        ...(emitStreamDelta ? { onTextDelta: emitStreamDelta } : {}),
        ...(input.onTypingChange ? { onTypingChange: input.onTypingChange } : {}),
        ...(disableOneOffHeliumCacheWrite ? { cacheControlOff: true } : {}),
        // Complex turns may think for as long as the turn allows.
        ...(routeDecision.tier === 'complex' ? {} : { answerByMs: ANSWER_BY_MS }),
      });
      if (result.ok) {
        const now = Date.now();
        rememberWarmRoute(userId, result.modelUsed, thinkingLevel, now);
        if (input.onWarmRoute) {
          input.onWarmRoute({ model: result.modelUsed, thinkingLevel, at: now });
        } else if (env.TEXT_SESSIONS && input.waitUntil) {
          input.waitUntil(
            env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`))
              .fetch('https://text-session/chat/warm-route', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: result.modelUsed, thinkingLevel, at: now }),
              })
              .catch(() => {}),
          );
        }
      }
    }
    flushStreamCleaner();
    if (result.usage) {
      logLlmUsage({
        feature: 'chat',
        model: result.modelUsed,
        userId,
        usage: result.usage,
        latencyMs: Date.now() - chatStartedAt,
        rounds: result.roundsUsed,
        toolCalls: result.toolCallsUsed,
        meta: {
          thinkingLevel,
          routeTier: routeDecision.tier,
          routeSource: routeDecision.source,
        },
      });
    }
    const cleanReply = visibleReply(result.reply);
    const turnMessages = buildTurnMessages(cleanReply);
    if (result.ok) {
      schedulePostTurnTasks(turnMessages.map((m) => m.text).join('\n\n'));
    }

    return {
      ok: result.ok,
      reply: cleanReply,
      ...(turnMessages.length > 0 ? { messages: turnMessages } : {}),
      modelUsed: result.modelUsed,
      thinkingLevel,
      searchQueries,
      startedTasks,
      inputRequests,
      mcpRequests,
      ...(selectedReplyTo ? { replyTo: selectedReplyTo } : {}),
      ...(attachedLinks.length > 0 ? { links: attachedLinks } : {}),
      ...(clientActions.length > 0 ? { clientActions } : {}),
      roundsUsed: result.roundsUsed,
      toolCallsUsed: result.toolCallsUsed,
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
  } finally {
    await mcpExecutor.close().catch(() => undefined);
  }
}
