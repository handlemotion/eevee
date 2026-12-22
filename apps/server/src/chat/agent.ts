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
  EEVEE_CHAT_SYSTEM_INSTRUCTION,
  isLegacyDefaultChatInstruction,
  isPlacesReflexToolName,
  isTimerReflexToolName,
  PLACES_REFLEX_TOOLS,
  secretRef,
  stripChatMarkdown,
  TIMER_REFLEX_TOOLS,
  type InputRequestView,
  type UserLocation,
} from '@eevee/shared';
import { buildAmbientContextStrings, fetchFastWeather, loadUserLocation } from '../context/ambient.js';
import type { Env } from '../env.js';
import { createInputRequest, InputError, listAvailableInputNames } from '../inputs/store.js';
import {
  DEFAULT_EDGE_CHAT_MODEL,
  FALLBACK_EDGE_CHAT_MODEL,
} from '../imessage/constants.js';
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
} from '../imessage/edge-chat.js';
import { createMcpTurnExecutor, getCloudMcpLiveToolset } from '../mcp/store.js';
import { buildCrossChannelContinuityContext } from '../memory/continuity.js';
import { MemoryEngine } from '../memory/engine.js';
import { executeMemoryTool, isMemoryToolName, MEMORY_LIVE_TOOLS, SOFT_MEMORY_GUIDANCE_INSTRUCTION } from '../memory/tools.js';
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
import { broadcastInputRequestUpdated } from '../tasks/notify.js';
import { listTaskRuntimeStatesByTaskIds, resolveEffectiveTaskStatus } from '../tasks/runtime-state.js';
import { listVault } from '../vault/store.js';
import {
  evaluateInlineDelegationRedirect,
  selectAdaptiveThinkingLevel,
  StreamingMarkdownCleaner,
} from './routing.js';

export interface UnifiedChatInputMessage {
  role: 'user' | 'model';
  text: string;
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
  /** Optional incremental plain-text delta callback for live SSE streaming. */
  onTextDelta?: (delta: string) => void;
  waitUntil?: (promise: Promise<unknown>) => void;
  fetchImpl?: typeof fetch;
}

export interface StartedTaskNotice {
  taskId: string;
  description: string;
  target: 'cloud' | 'computer';
  status: string;
}

export interface UnifiedChatResult {
  ok: boolean;
  reply: string;
  modelUsed: string;
  thinkingLevel: ThinkingLevel;
  searchQueries: string[];
  startedTasks: StartedTaskNotice[];
  inputRequests: InputRequestView[];
  roundsUsed: number;
  toolCallsUsed: number;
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
 * Converts incoming web/desktop chat history into strictly alternating Gemini `contents`,
 * preserving multimodal inline image/screen attachments.
 */
export function buildMultimodalGeminiContents(messages: UnifiedChatInputMessage[]): GeminiContent[] {
  const sliced = messages.slice(-24);
  const normalized: GeminiContent[] = [];

  for (const m of sliced) {
    const role: 'user' | 'model' = m.role === 'model' ? 'model' : 'user';
    const parts: GeminiContentPart[] = [];
    if (typeof m.text === 'string' && m.text.trim()) {
      parts.push({ text: m.text });
    }
    if (Array.isArray(m.attachments)) {
      for (const att of m.attachments.slice(0, 6)) {
        if (
          att &&
          typeof att.mimeType === 'string' &&
          typeof att.dataBase64 === 'string' &&
          att.dataBase64.length > 0
        ) {
          parts.push({
            inlineData: {
              mimeType: att.mimeType,
              data: att.dataBase64,
            },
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

async function resolveOnlineDesktopComputer(
  db: D1Database,
  userId: string,
): Promise<{ id: string; name: string; capabilities: string[]; lastSeenAt: number } | null> {
  const { results } = await db
    .prepare(
      "select id, name, capabilities, last_seen_at as lastSeenAt from computers where user_id = ? and platform not like 'webos%' order by last_seen_at desc limit 5",
    )
    .bind(userId)
    .all<{ id: string; name: string; capabilities: string; lastSeenAt: number }>()
    .catch(() => ({ results: [] }));

  const rows = (results ?? []).map((r) => {
    let capabilities: string[] = [];
    try {
      const parsed = JSON.parse(r.capabilities) as unknown;
      if (Array.isArray(parsed)) capabilities = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      // Ignore malformed capabilities
    }
    return { id: r.id, name: r.name, capabilities, lastSeenAt: r.lastSeenAt };
  });
  if (rows.length === 0) return null;

  const onlineThreshold = Date.now() - 5 * 60_000;
  const onlineCua = rows.find(
    (r) => r.lastSeenAt > onlineThreshold && (r.capabilities.includes('cua') || r.capabilities.includes('computer-tasks')),
  );
  if (onlineCua) return onlineCua;
  const anyCua = rows.find((r) => r.capabilities.includes('cua') || r.capabilities.includes('computer-tasks'));
  if (anyCua) return anyCua;
  return rows[0] ?? null;
}

export async function runUnifiedChatTurn(input: UnifiedChatInput): Promise<UnifiedChatResult> {
  const { env, userId, apiKey } = input;
  const thinkingLevel = resolveChatThinkingLevel(input.mode, input.messages);
  const resolved = resolveEdgeGeminiModel(env.CHAT_MODEL ?? DEFAULT_EDGE_CHAT_MODEL, DEFAULT_EDGE_CHAT_MODEL);
  const model = resolved.model;
  const memoryEngine = new MemoryEngine(env.DB, userId, {
    ...(apiKey
      ? {
          embeddings: {
            geminiApiKey: apiKey,
            ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
          },
        }
      : {}),
  });
  const latestUserQuery =
    [...input.messages].reverse().find((m) => m.role === 'user' && m.text.trim())?.text.trim() ?? '';

  // Single-wave parallel context fetch: chain weather off location and runtime states
  // off active tasks so zero sequential D1/network waterfalls delay the first token.
  const locationAndWeatherPromise = (async () => {
    const loc =
      input.location !== undefined
        ? input.location
        : await loadUserLocation(env.DB, userId).catch(() => null);
    const wx = loc
      ? await fetchFastWeather(loc, {
          timeoutMs: 280,
          ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
        }).catch(() => null)
      : null;
    return { location: loc, weather: wx };
  })();

  const recentTasksWithRuntimePromise = (async () => {
    const recentTasks = await env.DB.prepare(
      "select id, title, description, status, target from tasks where user_id = ? and status in ('queued', 'provisioning', 'running', 'paused') order by updated_at desc limit 6",
    )
      .bind(userId)
      .all<{ id: string; title: string | null; description: string; status: string; target: string }>()
      .then((r) => r.results ?? [])
      .catch(() => []);
    if (recentTasks.length === 0) {
      return { recentTasksRaw: recentTasks, runtimeByTask: new Map() };
    }
    const runtimeByTask = await listTaskRuntimeStatesByTaskIds(
      env,
      userId,
      recentTasks.map((t) => t.id),
    ).catch(() => new Map());
    return { recentTasksRaw: recentTasks, runtimeByTask };
  })();

  const [
    mcpToolset,
    memorySeed,
    voiceContinuity,
    { location, weather },
    desktopComputer,
    { recentTasksRaw, runtimeByTask },
    availableInputs,
    vaultItems,
    proactiveCtx,
  ] = await Promise.all([
    getCloudMcpLiveToolset(env, userId).catch(() => ({
      declarations: [],
      contextHint: '',
      connectedServerCount: 0,
      enabledToolCount: 0,
    })),
    Promise.race([
      memoryEngine
        .loadSessionMemorySeed({
          ...(latestUserQuery ? { queryText: latestUserQuery } : {}),
        })
        .catch(() => ({ enabled: false, context: '' })),
      new Promise<{ enabled: boolean; context: string }>((resolve) =>
        setTimeout(() => resolve({ enabled: true, context: '' }), 350),
      ),
    ]),
    buildCrossChannelContinuityContext(env.DB, userId, { currentChannel: 'chat' }).catch(() => ''),
    locationAndWeatherPromise,
    resolveOnlineDesktopComputer(env.DB, userId).catch(() => null),
    recentTasksWithRuntimePromise,
    listAvailableInputNames(env, userId).catch(() => []),
    listVault(env, userId).catch(() => []),
    env.TEXT_SESSIONS
      ? Promise.race([
          env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`))
            .fetch('https://text-session/proactive/context')
            .then((res) =>
              res.ok
                ? (res.json() as Promise<{ watches?: ProactiveWatchRecord[]; recentAlerts?: ProactiveAlertRecord[] }>)
                : { watches: [], recentAlerts: [] },
            )
            .catch(() => ({ watches: [], recentAlerts: [] })),
          new Promise<{ watches: ProactiveWatchRecord[]; recentAlerts: ProactiveAlertRecord[] }>((resolve) =>
            setTimeout(() => resolve({ watches: [], recentAlerts: [] }), 250),
          ),
        ])
      : Promise.resolve({ watches: [] as ProactiveWatchRecord[], recentAlerts: [] as ProactiveAlertRecord[] }),
  ]);

  const { timeContext, ambientContext } = buildAmbientContextStrings({
    location,
    weather,
    ...(input.timeZone?.trim() ? { timeZone: input.timeZone.trim() } : {}),
  });

  const systemParts: string[] = [
    resolveUnifiedChatSystemInstruction(input.systemInstruction),
    PROACTIVE_FOLLOW_THROUGH_GUIDANCE,
    timeContext,
  ];
  if (ambientContext.trim()) {
    systemParts.push(ambientContext.trim());
  }
  const activeWatchesHint = formatActiveWatchesContext(proactiveCtx.watches ?? []);
  if (activeWatchesHint) {
    systemParts.push(activeWatchesHint);
  }
  const recentProactiveHint = formatRecentProactiveContext(proactiveCtx.recentAlerts ?? []);
  if (recentProactiveHint) {
    systemParts.push(recentProactiveHint);
  }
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
  if (leadingModelTurns.length > 0) {
    systemParts.push(
      `Recent message you just sent the user (they are replying directly to this):\n${leadingModelTurns.join('\n')}`,
    );
  }
  if (memorySeed.enabled) {
    systemParts.push(SOFT_MEMORY_GUIDANCE_INSTRUCTION);
    if (memorySeed.context.trim()) {
      systemParts.push(`Relevant user memory:\n${memorySeed.context.trim()}`);
    }
  }
  if (voiceContinuity.trim()) {
    systemParts.push(voiceContinuity.trim());
  }
  if (mcpToolset.contextHint) {
    systemParts.push(mcpToolset.contextHint);
  }
  if (desktopComputer) {
    systemParts.push(
      `Connected desktop available: "${desktopComputer.name}" (use delegate_task with target: "computer" when the user wants actions performed on their Mac).`,
    );
  }
  if (vaultItems.length > 0) {
    const vaultLines = vaultItems
      .slice(0, 20)
      .map((v) => `- ${v.title} (${v.kind}, ref: ${v.name}${v.url ? `, ${v.url}` : ''})`)
      .join('\n');
    systemParts.push(
      `Saved Vault items available to delegated work (metadata only, never ask the user for these again unless missing):\n${vaultLines}`,
    );
  }
  if (availableInputs.length > 0) {
    systemParts.push(
      `Sealed secure inputs already provided by the user (pass via delegate_task inputNames or resume_task; raw values are never in chat): ${availableInputs.map((i) => i.name).join(', ')}.`,
    );
  }
  if (recentTasksRaw.length > 0) {
    const taskLines = recentTasksRaw
      .map((t) => {
        const rt = runtimeByTask.get(t.id);
        const effStatus = resolveEffectiveTaskStatus(t.status, rt);
        const label = t.title || t.description.slice(0, 80);
        if (effStatus === 'paused') {
          return `- [PAUSED, id=${t.id}] ${label} — waiting on user: "${rt?.pauseMessage ?? 'paused'}"`;
        }
        return `- [${effStatus}, id=${t.id}] ${label}`;
      })
      .join('\n');
    systemParts.push(
      `Active/paused background work (internal only — never cite raw IDs or sandbox jargon to the user; if a task is PAUSED and the user says they completed the action, call resume_task immediately):\n${taskLines}`,
    );
  }

  // Build unified function declarations: web_search, delegate_task, pause/resume/cancel, secure inputs, confirmation, memory, Cloud MCP.
  const declarations: GeminiFunctionDeclaration[] = [
    {
      name: 'web_search',
      description: 'Search the live web for current facts, news, docs, prices, weather, or places.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Concise web search query.' },
        },
        required: ['query'],
      }),
    },
    {
      name: 'request_secure_input',
      description:
        'Show a secure inline form in chat to collect sensitive info (login credentials, password, payment card, API key, or one-time code) without raw values ever entering chat history or model context. Sealed values can then be passed directly into delegate_task.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short card heading, e.g. "Google sign-in" or "Billing card".' },
          description: { type: 'string', description: 'Brief 1-line explanation of why this is needed.' },
          fields: {
            type: 'array',
            description: '1 to 8 fields to collect.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Identifier for {{secret:NAME}}, e.g. google_password.' },
                label: { type: 'string', description: 'Human label shown on the form.' },
                kind: { type: 'string', enum: ['text', 'email', 'secret', 'otp'] },
                description: { type: 'string', description: 'Short placeholder hint.' },
                url: { type: 'string', description: 'Optional https:// URL where the user can find this value.' },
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
      name: 'delegate_task',
      description:
        'Hidden backend worker STRICTLY for genuinely heavy, long-running, or multi-step autonomous work: coding, shell workflows, deploys, complex multi-site browser automation (opening support tickets, requesting refunds, cancelling subscriptions, filling forms, bookings, checkouts, deep research), Vault/1Password credentialed web flows, or desktop GUI control via target="computer". NEVER use for quick lookups, web_search, weather/time, memory, countdown timers (set_timer/list_timers/cancel_timer), nearby places or live traffic ETA (find_places/get_travel_time), reminders (schedule_check_in), home/TV/music/lights control, or connected MCP reads/simple writes (email, calendar, docs, notes) — even across multiple sequential or parallel tool calls.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Clear, self-contained instruction for the agent.' },
          target: {
            type: 'string',
            enum: ['auto', 'cloud', 'computer'],
            description: 'Use "cloud" for isolated cloud work, "computer" to control the user\'s Mac, or "auto" (default).',
          },
          inputNames: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of secure input names already provided by the user to pass into this task.',
          },
          urgency: { type: 'string', enum: ['routine', 'urgent', 'context_only'] },
        },
        required: ['task'],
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
        'Resume a paused background task (re-waking its preserved sandbox without losing progress) once the user completes an action (e.g. clicking Yes on Gmail) or provides new info.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Paused task ID.' },
          message: {
            type: 'string',
            description: 'What the user did or replied (e.g. "User clicked Yes on Gmail").',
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
      description: 'Check the status of recent, paused, or currently running background agent work.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'Max items to return (default 10).' },
        },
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
      name: 'request_confirmation',
      description: 'Request explicit human approval before an irreversible action (purchases, sending external messages, deletions).',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Short plain-English summary of what requires approval.' },
          idempotencyKey: { type: 'string', description: 'Unique key for this confirmation.' },
        },
        required: ['summary', 'idempotencyKey'],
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
      roundsUsed: 0,
      toolCallsUsed: 0,
      error: 'No valid user messages provided.',
    };
  }

  const searchQueries: string[] = [];
  const startedTasks: StartedTaskNotice[] = [];
  const inputRequests: InputRequestView[] = [];
  const sessionId = input.sessionId?.trim() || 'web-chat';
  const useChatGpt = Boolean(input.chatgptAccessToken);
  const availableToolNames = declarations.map((d) => d.name);
  let delegationRedirectedOnce = false;
  const mcpExecutor = createMcpTurnExecutor(env, userId, {
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
  });

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (name === 'web_search') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) return { error: 'query is required' };
        if (!searchQueries.includes(query)) searchQueries.push(query);
        if (!apiKey) {
          return { error: 'web_search is handled natively by ChatGPT.' };
        }
        return runEdgeWebSearch(apiKey, query, {
          model,
          thinkingLevel: 'low',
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
            note: 'A secure input form is now displayed inline in chat. Ask the user briefly to fill it in — raw values stay sealed and will be passed safely to delegated tasks.',
          };
        } catch (err) {
          return {
            error: err instanceof InputError ? err.message : err instanceof Error ? err.message : 'Invalid secure input request.',
          };
        }
      }

      if (name === 'delegate_task') {
        const description = typeof args.task === 'string' ? args.task.trim() : '';
        if (!description) return { error: 'task description is required' };
        const rawTarget: 'auto' | 'cloud' | 'computer' =
          args.target === 'computer' ? 'computer' : args.target === 'cloud' ? 'cloud' : 'auto';
        const inputNames = Array.isArray(args.inputNames)
          ? args.inputNames.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : undefined;

        if (!delegationRedirectedOnce) {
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

        const requestedTarget = rawTarget === 'computer' ? 'computer' : 'cloud';
        const computerId = requestedTarget === 'computer' ? desktopComputer?.id : undefined;

        const taskStub = env.TASKS.get(env.TASKS.idFromName(`user:${userId}`));
        const taskRes = await taskStub.fetch('https://task-coordinator/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            userId,
            description,
            target: requestedTarget,
            ...(computerId ? { computerId } : {}),
            ...(inputNames && inputNames.length > 0 ? { inputNames } : {}),
            ...(input.serverOrigin ? { serverOrigin: input.serverOrigin } : {}),
            sessionId,
            urgency:
              args.urgency === 'urgent' || args.urgency === 'context_only' ? args.urgency : 'routine',
          }),
        });
        const data = (await taskRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (!taskRes.ok) {
          return { error: typeof data.message === 'string' ? data.message : 'Could not start agent work.' };
        }
        const taskId = typeof data.taskId === 'string' ? data.taskId : '';
        const status = typeof data.status === 'string' ? data.status : 'provisioning';
        if (taskId) {
          startedTasks.push({
            taskId,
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
          note: 'Started in the background on the user\'s agent. Give a concise, natural acknowledgement without citing internal task IDs or sandbox jargon.',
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
        const limit = Math.min(Math.max(typeof args.limit === 'number' ? args.limit : 10, 1), 20);
        const { results } = await env.DB.prepare(
          'select id, description, status, target, urgency, created_at as createdAt, finished_at as finishedAt from tasks where user_id = ? order by created_at desc limit ?',
        )
          .bind(userId, limit)
          .all<{
            id: string;
            description: string;
            status: string;
            target: string;
            urgency: string;
            createdAt: number;
            finishedAt: number | null;
          }>();
        const rows = results ?? [];
        const rtMap = await listTaskRuntimeStatesByTaskIds(
          env,
          userId,
          rows.map((r) => r.id),
        ).catch(() => new Map());
        return {
          items: rows.map((r) => {
            const rt = rtMap.get(r.id);
            return {
              ...r,
              status: resolveEffectiveTaskStatus(r.status, rt),
              ...(rt?.pauseMessage ? { pauseMessage: rt.pauseMessage, pauseKind: rt.pauseKind } : {}),
            };
          }),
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

      if (name === 'request_confirmation') {
        const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
        const idempotencyKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
        if (!summary || !idempotencyKey) return { error: 'summary and idempotencyKey are required' };
        const gateStub = env.CONFIRMATIONS.get(env.CONFIRMATIONS.idFromName(`user:${userId}`));
        const res = await gateStub.fetch('https://confirmation-gate/op', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op: 'prompt', input: { summary, idempotencyKey } }),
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
          model,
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
  const emitStreamDelta = input.onTextDelta
    ? (rawDelta: string) => {
        const cleaned = markdownCleaner!.push(rawDelta);
        if (cleaned) input.onTextDelta!(cleaned);
      }
    : undefined;

  const flushStreamCleaner = () => {
    if (markdownCleaner && input.onTextDelta) {
      const tail = markdownCleaner.flush();
      if (tail) input.onTextDelta(tail);
    }
  };

  try {
    if (useChatGpt && input.chatgptAccessToken) {
      const cgModel = input.chatgptModel?.trim() || env.CHATGPT_MODEL?.trim() || DEFAULT_CHATGPT_MODEL;
      const cgResult = await runChatGptResponsesTurn({
        accessToken: input.chatgptAccessToken,
        model: cgModel,
        thinkingLevel,
        systemInstruction: systemParts.join('\n\n'),
        contents,
        functionDeclarations: declarations,
        executeTool,
        ...(emitStreamDelta ? { onTextDelta: emitStreamDelta } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      });
      flushStreamCleaner();
      for (const q of cgResult.searchQueries) {
        if (!searchQueries.includes(q)) searchQueries.push(q);
      }
      return {
        ok: cgResult.ok,
        reply: stripChatMarkdown(cgResult.reply, { preserveLinks: true }),
        modelUsed: cgResult.modelUsed,
        thinkingLevel,
        searchQueries,
        startedTasks,
        inputRequests,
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
        roundsUsed: 0,
        toolCallsUsed: 0,
        error: 'Connect Sign in with ChatGPT or configure a Gemini API key in Settings.',
      };
    }

    const result = await runEdgeChatTurn({
      apiKey,
      model,
      thinkingLevel,
      fallbackModel: FALLBACK_EDGE_CHAT_MODEL,
      systemInstruction: systemParts.join('\n\n'),
      contents,
      functionDeclarations: declarations,
      ...(emitStreamDelta ? { onTextDelta: emitStreamDelta } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      executeTool,
    });
    flushStreamCleaner();

    return {
      ok: result.ok,
      reply: stripChatMarkdown(result.reply, { preserveLinks: true }),
      modelUsed: result.modelUsed,
      thinkingLevel,
      searchQueries,
      startedTasks,
      inputRequests,
      roundsUsed: result.roundsUsed,
      toolCallsUsed: result.toolCallsUsed,
      ...(result.error ? { error: result.error } : {}),
    };
  } finally {
    await mcpExecutor.close().catch(() => undefined);
  }
}
