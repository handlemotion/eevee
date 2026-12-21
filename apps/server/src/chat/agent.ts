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
  stripChatMarkdown,
} from '@eevee/shared';
import { buildAmbientContextStrings, fetchFastWeather, loadUserLocation } from '../context/ambient.js';
import type { Env } from '../env.js';
import {
  DEFAULT_EDGE_CHAT_MODEL,
  DEFAULT_EDGE_THINKING_LEVEL,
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
import { callCloudMcpTool, getCloudMcpLiveToolset } from '../mcp/store.js';
import { MemoryEngine } from '../memory/engine.js';
import { executeMemoryTool, isMemoryToolName, MEMORY_LIVE_TOOLS, SOFT_MEMORY_GUIDANCE_INSTRUCTION } from '../memory/tools.js';
import { DEFAULT_CHATGPT_MODEL, runChatGptResponsesTurn } from '../openai/responses-chat.js';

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
  sessionId?: string;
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

export function resolveChatThinkingLevel(mode?: 'auto' | 'fast' | 'deep'): ThinkingLevel {
  if (mode === 'deep') return 'high';
  if (mode === 'fast') return 'low';
  return DEFAULT_EDGE_THINKING_LEVEL;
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
  const thinkingLevel = resolveChatThinkingLevel(input.mode);
  const resolved = resolveEdgeGeminiModel(env.CHAT_MODEL ?? DEFAULT_EDGE_CHAT_MODEL, DEFAULT_EDGE_CHAT_MODEL);
  const model = resolved.model;
  const memoryEngine = new MemoryEngine(env.DB, userId);

  const [mcpToolset, memorySeed, location, desktopComputer] = await Promise.all([
    getCloudMcpLiveToolset(env, userId).catch(() => ({
      declarations: [],
      contextHint: '',
      connectedServerCount: 0,
      enabledToolCount: 0,
    })),
    Promise.race([
      (async () => {
        const profile = await memoryEngine.getProfile();
        if (!profile.enabled) return { enabled: false, context: '' };
        const context = await memoryEngine.buildSessionMemoryContext();
        return { enabled: true, context };
      })().catch(() => ({ enabled: false, context: '' })),
      new Promise<{ enabled: boolean; context: string }>((resolve) =>
        setTimeout(() => resolve({ enabled: true, context: '' }), 350),
      ),
    ]),
    loadUserLocation(env.DB, userId).catch(() => null),
    resolveOnlineDesktopComputer(env.DB, userId).catch(() => null),
  ]);

  const weather = location
    ? await fetchFastWeather(location, {
        timeoutMs: 280,
        ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
      }).catch(() => null)
    : null;

  const { timeContext, ambientContext } = buildAmbientContextStrings({
    location,
    weather,
    ...(input.timeZone?.trim() ? { timeZone: input.timeZone.trim() } : {}),
  });

  const systemParts: string[] = [
    resolveUnifiedChatSystemInstruction(input.systemInstruction),
    timeContext,
  ];
  if (ambientContext.trim()) {
    systemParts.push(ambientContext.trim());
  }
  if (memorySeed.enabled) {
    systemParts.push(SOFT_MEMORY_GUIDANCE_INSTRUCTION);
    if (memorySeed.context.trim()) {
      systemParts.push(`Relevant user memory:\n${memorySeed.context.trim()}`);
    }
  }
  if (mcpToolset.contextHint) {
    systemParts.push(mcpToolset.contextHint);
  }
  if (desktopComputer) {
    systemParts.push(
      `Connected desktop available: "${desktopComputer.name}" (use delegate_task with target: "computer" when the user wants actions performed on their Mac).`,
    );
  }

  // Build unified function declarations: web_search, delegate_task, task status/cancel, confirmation, memory, Cloud MCP.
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
      name: 'delegate_task',
      description:
        'Delegate heavy, multi-step, or action-oriented work to the user\'s dedicated `agy` agent (cloud sandbox with browser/shell/Vault/1Password, or connected Mac desktop GUI). Use for opening support tickets, requesting refunds, cancelling subscriptions, filling forms, browsing sites, coding, deployments, bookings, checkouts, or desktop control. Do NOT use for quick lookups your MCP tools or web_search can answer directly.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Clear, self-contained instruction for the agent.' },
          target: {
            type: 'string',
            enum: ['cloud', 'computer'],
            description: 'Use "cloud" for isolated cloud sandbox work (default) or "computer" to control the user\'s Mac.',
          },
          urgency: { type: 'string', enum: ['routine', 'urgent', 'context_only'] },
        },
        required: ['task'],
      }),
    },
    {
      name: 'list_tasks',
      description: 'Check the status of recent or currently running background agent work.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          limit: { type: 'integer', description: 'Max items to return (default 10).' },
        },
      }),
    },
    {
      name: 'cancel_task',
      description: 'Cancel a currently running background task by id.',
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
    {
      name: 'schedule_check_in',
      description:
        'Schedule a proactive future check-in or recurring watch (for example: rechecking train/flight/hotel prices on a date, following up on a refund, checking if a deadline is approaching, or watching availability). When due, Eevee checks live web search and connected read-only apps and messages the user in web chat.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short human-readable label (e.g. "Recheck Amtrak BOS-NYC prices").' },
          details: { type: 'string', description: 'Clear instruction for what to check when the check-in fires.' },
          dueAtIso: { type: 'string', description: 'ISO-8601 timestamp for when to check first (e.g. 2026-12-28T15:00:00Z).' },
          repeatEveryHours: { type: 'integer', description: 'Optional repeat cadence in hours (1..720) for ongoing watches.' },
          expiresAtIso: { type: 'string', description: 'Optional ISO-8601 end date for recurring watches.' },
          sourceRef: { type: 'string', description: 'Optional URL or reference.' },
        },
        required: ['title', 'details', 'dueAtIso'],
      }),
    },
    {
      name: 'list_check_ins',
      description: 'List active scheduled proactive check-ins and deadline watches for the user.',
      parameters: toGeminiRestSchema({ type: 'object', properties: {} }),
    },
    {
      name: 'cancel_check_in',
      description: 'Cancel a scheduled proactive check-in or watch by id.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          checkInId: { type: 'string', description: 'Check-in ID from list_check_ins.' },
        },
        required: ['checkInId'],
      }),
    },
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
      roundsUsed: 0,
      toolCallsUsed: 0,
      error: 'No valid user messages provided.',
    };
  }

  const searchQueries: string[] = [];
  const startedTasks: StartedTaskNotice[] = [];
  const sessionId = input.sessionId?.trim() || 'web-chat';
  const useChatGpt = Boolean(input.chatgptAccessToken);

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
          ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        });
      }

      if (name === 'delegate_task') {
        const description = typeof args.task === 'string' ? args.task.trim() : '';
        if (!description) return { error: 'task description is required' };
        const requestedTarget = args.target === 'computer' ? 'computer' : 'cloud';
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
          note: 'Started in the background on the user\'s agent. Give a concise, natural acknowledgement without citing internal task IDs or sandbox jargon.',
        };
      }

      if (name === 'list_tasks') {
        const limit = Math.min(Math.max(typeof args.limit === 'number' ? args.limit : 10, 1), 20);
        const { results } = await env.DB.prepare(
          'select id, description, status, target, urgency, created_at as createdAt, finished_at as finishedAt from tasks where user_id = ? order by created_at desc limit ?',
        )
          .bind(userId, limit)
          .all();
        return { items: results ?? [] };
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

      if (name === 'schedule_check_in') {
        if (!env.TEXT_SESSIONS) return { error: 'Scheduled check-ins are unavailable.' };
        const tsStub = env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`));
        const res = await tsStub.fetch('https://text-session/proactive/watches', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            userId,
            title: args.title,
            details: args.details,
            dueAtIso: args.dueAtIso,
            kind: 'check_in',
            ...(args.repeatEveryHours !== undefined ? { repeatEveryHours: args.repeatEveryHours } : {}),
            ...(args.expiresAtIso !== undefined ? { expiresAtIso: args.expiresAtIso } : {}),
            ...(args.sourceRef !== undefined ? { sourceRef: args.sourceRef } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return { ok: res.ok, ...data };
      }

      if (name === 'list_check_ins') {
        if (!env.TEXT_SESSIONS) return { watches: [] };
        const tsStub = env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`));
        const res = await tsStub.fetch('https://text-session/proactive/watches');
        const data = (await res.json().catch(() => ({ watches: [] }))) as Record<string, unknown>;
        return data;
      }

      if (name === 'cancel_check_in') {
        const checkInId = typeof args.checkInId === 'string' ? args.checkInId.trim() : '';
        if (!checkInId) return { error: 'checkInId is required' };
        if (!env.TEXT_SESSIONS) return { error: 'Scheduled check-ins are unavailable.' };
        const tsStub = env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`));
        const url = new URL(`https://text-session/proactive/watches/${encodeURIComponent(checkInId)}`);
        url.searchParams.set('userId', userId);
        const res = await tsStub.fetch(url.toString(), { method: 'DELETE' });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return { ok: res.ok, ...data };
      }

      if (isMemoryToolName(name)) {
        const outcome = await executeMemoryTool(memoryEngine, name, args, sessionId);
        const resObj =
          typeof outcome.result === 'object' && outcome.result !== null && !Array.isArray(outcome.result)
            ? (outcome.result as Record<string, unknown>)
            : { result: outcome.result };
        return outcome.isError ? { error: 'Memory tool error', ...resObj } : resObj;
      }

      const mcpResult = await callCloudMcpTool(env, userId, name, args);
      if (mcpResult !== null) {
        const payload =
          typeof mcpResult.result === 'object' && mcpResult.result !== null && !Array.isArray(mcpResult.result)
            ? (mcpResult.result as Record<string, unknown>)
            : { result: mcpResult.result };
        return mcpResult.isError ? { isError: true, ...payload } : payload;
      }

      return { error: `Unknown tool: ${name}` };
  };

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
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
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
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    executeTool,
  });

  return {
    ok: result.ok,
    reply: stripChatMarkdown(result.reply, { preserveLinks: true }),
    modelUsed: result.modelUsed,
    thinkingLevel,
    searchQueries,
    startedTasks,
    roundsUsed: result.roundsUsed,
    toolCallsUsed: result.toolCallsUsed,
    ...(result.error ? { error: result.error } : {}),
  };
}
