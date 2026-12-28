// Cloud-side Gemini Live Interactions API client.
// Moves GEMINI_API_KEY out of macOS Keychain into Cloudflare Workers so users can
// sign in to Granola and start talking immediately without pasting a local API key.

import {
  DEFAULT_AUTH_TOKEN_TTL_SECONDS,
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_TOOLS,
  DEFAULT_OPENAI_VOICE,
  DEFAULT_THINKING_LEVEL,
  DEFAULT_VOICE,
  EEVEE_VOICE_SYSTEM_INSTRUCTION,
  GEMINI_VOICES,
  LIVE_INTERACTIONS_API_BASE,
  OPENAI_VOICES,
  PLACES_REFLEX_TOOLS,
  SEND_CHAT_MESSAGE_TOOL,
  TASK_TITLE_GUIDANCE,
  TIMER_REFLEX_TOOLS,
  DESKTOP_LOCAL_TOOLS_HINT,
  GET_CLIPBOARD_TOOL_NAME,
  buildEffectiveVoiceSystemInstruction,
  formatDesktopContextHint,
  normalizeDesktopContext,
  isOpenAiGptLiveModel,
  isOpenAiLiveModel,
  type ThinkingLevel,
  type UserLocation,
} from '@eevee/shared';
import { EEVEE_PLAN_AWARENESS_GUIDANCE } from '../billing/context.js';
import { isUserInLegacyGrace } from '../billing/store.js';
import { assemblePromptSections, buildEeveeTurnContext, formatTvDevicesContext } from '../chat/turn-context.js';
import type { Env } from '../env.js';
import { MemoryEngine } from '../memory/engine.js';
import {
  CLARIFICATION_GUIDANCE_INSTRUCTION,
  MEMORY_LIVE_TOOLS,
  SOFT_MEMORY_GUIDANCE_INSTRUCTION,
} from '../memory/tools.js';
import { PROACTIVE_FOLLOW_THROUGH_GUIDANCE, PROACTIVE_LIVE_TOOLS } from '../proactive/tools.js';
import { getSecret } from '../secrets.js';
import { TokenNotConfiguredError } from '../token.js';

/** Runs the tools behind a voice call. OpenAI's own starting point for GPT-Live ($0.10/$0.50 per 1M). */
export const DEFAULT_GPT_LIVE_DELEGATION_MODEL = 'gpt-6-luna';
/** Seconds of silence before GPT-Live drops from $0.05/min active billing to $0.02/min WebRTC standby (5s API minimum). */
export const DEFAULT_GPT_LIVE_STANDBY_IDLE_SECONDS = 5;
/** Seconds of silence before Gemini Live Duplex 1 drops from $0.09/min active billing to $0.02/min WebRTC standby. */
export const DEFAULT_GEMINI_LIVE_STANDBY_IDLE_SECONDS = 10;
/** Cap per-tool description length sent in OpenAI voice schemas to reduce delegated input tokens. */
export const MAX_OPENAI_TOOL_DESCRIPTION_CHARS = 240;
/** Upper bound on output tokens (including low-effort reasoning) per delegated voice turn. */
export const DEFAULT_GPT_LIVE_MAX_OUTPUT_TOKENS = 1024;

export {
  VoicePostHangupQueue,
  createVoiceCallFollowThroughHandler,
  formatPostHangupConfirmation,
  persistPostHangupConfirmationToChat,
  type FlushOnHangupOptions,
  type FlushOnHangupResult,
  type VoiceCallFollowThroughHandler,
  type VoiceCallFollowThroughHandlerOptions,
  type VoiceCallFollowThroughHangupResult,
  type VoiceFollowThroughItem,
  type VoiceFollowThroughKind,
} from './post-hangup.js';

export const POST_HANGUP_FOLLOW_THROUGH_GUIDANCE =
  'Queued tasks, emails, and follow-up watches continue seamlessly in the background after end_call and post a short confirmation in chat; never keep the user on the line waiting for background work once they are ready to hang up.';

export const SEND_CHAT_MESSAGE_GUIDANCE =
  'You CAN send messages directly into the user\'s Eevee web/desktop chat during a voice call using send_chat_message — never say you cannot send messages to chat. Whenever the user asks you to send, drop, or text something to them in chat ("send it to me through chat", "drop that link in chat", "put it in chat", "mándamelo por el chat"), call send_chat_message immediately with all relevant details/links/facts and confirm briefly once called.';

export const LIST_TASKS_TOOL: Record<string, unknown> = {
  type: 'function',
  name: 'list_tasks',
  description:
    'Search, recall, or check the status and findings of past or currently running background work. Call this whenever the user asks about something you checked or researched earlier (e.g. "what did you find about those seats?", "what were the contract terms?"). Never mention tasks or sandboxes to the user.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Keywords to search past work by title, description, or findings.',
      },
      taskId: {
        type: 'string',
        description: 'Optional ID to fetch the full untruncated result and saved deliverables.',
      },
      status: {
        type: 'string',
        enum: ['all', 'active', 'running', 'paused', 'completed', 'failed'],
        description: 'Optional status filter (defaults to all).',
      },
      limit: {
        type: 'integer',
        description: 'Max items to return (default 8, max 20).',
      },
    },
  },
};

export const DELEGATE_TASK_TOOL: Record<string, unknown> = {
  type: 'function',
  name: 'delegate_task',
  description:
    'Hidden backend worker STRICTLY for heavy, long-running, or multi-step autonomous work: coding, deploys, shell commands, complex multi-site browser automation (form filling, bookings, checkouts, deep research), checking on a company or government site whether a bill is paid or what is owed, or desktop GUI control (target: "computer"). NEVER use delegate_task for sending a message to chat (send_chat_message), quick lookups, web searches, weather/time, countdown timers (set_timer/list_timers/cancel_timer), places or live travel time (find_places/get_travel_time), reminders (schedule_check_in), home/TV/music/lights control (tv_control/media_control/home_control/play_music), email/inbox checks, thread lookups, Drive docs/sheets/files, calendars, meetings, notes, or anything your connected MCP tools can do directly — even if it takes multiple sequential or parallel calls. NEVER mention tasks, background tasks, sandboxes, or delegation to the user.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: TASK_TITLE_GUIDANCE },
      task: {
        type: 'string',
        description: 'Clear, self-contained internal instruction describing what should be accomplished.',
      },
      target: {
        type: 'string',
        enum: ['auto', 'computer', 'cloud'],
        description:
          'Where to run the work. Use "computer" to control apps, windows, browser tabs, or UI on the user\'s own desktop via Cua Driver. Use "cloud" for isolated cloud coding, shell, or browser work. Defaults to "auto" (uses cloud when connected, otherwise falls back to your computer).',
      },
      urgency: {
        type: 'string',
        enum: ['routine', 'urgent', 'context_only'],
        description: 'Optional urgency level (defaults to routine).',
      },
    },
    required: ['title', 'task'],
  },
};

export const WEB_SEARCH_LIVE_TOOL: Record<string, unknown> = {
  type: 'function',
  name: 'web_search',
  description:
    'Search the live web for current facts, news, weather, prices, product links, or quick lookups.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Concise web search query.' },
    },
    required: ['query'],
  },
};

/**
 * The only GPT-Live events the web and desktop clients read from the WebRTC data channel.
 * Everything else stays off it: events that echo the session config (`session.started`,
 * nested `response.created` / `response.completed`) carry every tool schema, and with many
 * connected MCP tools they exceed the channel's 256 KB message limit and fail the call.
 * Add an event here before handling it in `web-voice-call.ts` or desktop `openai-realtime.ts`.
 */
export const GPT_LIVE_CLIENT_SERVER_EVENTS: ReadonlyArray<{ type: string; response_event?: string }> = [
  { type: 'session.input_transcript.delta' },
  { type: 'session.output_transcript.delta' },
  { type: 'session.closed' },
  { type: 'error' },
  { type: 'response.event', response_event: 'response.output_item.done' },
];

export interface CloudLiveInteractionInput {
  model?: string;
  voice?: string;
  language?: string;
  timeZone?: string;
  location?: UserLocation | null;
  waitUntil?: (promise: Promise<unknown>) => void;
  thinkingLevel?: ThinkingLevel;
  systemInstruction?: string;
  memoryContext?: string;
  tools?: Array<Record<string, unknown>>;
  /** Optional lightweight metadata from the desktop app: frontmost app, window title, browser URL. Untrusted; normalized here. */
  desktopContext?: unknown;
  /** Optional speaker recognition metadata (multi-speaker room awareness + owner-only sensitive tool policy). */
  speakerRecognition?: {
    enabled: boolean;
    ownerName?: string;
    enrolled?: boolean;
    protectSensitiveTools?: boolean;
  };
  tokenTtlSeconds?: number;
  /** Required for OpenAI GPT-Live models (`gpt-live-1.2`, `gpt-live-1`), which exchange WebRTC SDP via `POST /v1/live/sessions`. */
  sdpOffer?: string;
  fetchImpl?: typeof fetch;
}

export interface CloudLiveInteractionGrant {
  provider: 'gemini' | 'openai';
  protocol?: 'gemini-live' | 'openai-realtime' | 'openai-live';
  interactionId: string;
  authToken: string;
  sdpAnswer?: string;
  expiresAt: string;
  model: string;
  voice: string;
  thinkingLevel: string;
}

export async function resolveVoiceKey(env: Env, userId?: string): Promise<string> {
  const hosted = env.GEMINI_API_KEY?.trim() || '';
  if (hosted) return hosted;
  if (userId && env.DB && (await isUserInLegacyGrace(env.DB, userId).catch(() => false))) {
    const legacy = (await getSecret(env, userId, 'GEMINI_API_KEY').catch(() => undefined))?.trim() || '';
    if (legacy) return legacy;
  }
  throw new TokenNotConfiguredError();
}

export async function resolveOpenAiApiKey(env: Env, userId?: string): Promise<string | undefined> {
  const hosted = env.OPENAI_API_KEY?.trim() || '';
  if (hosted) return hosted;
  if (userId && env.DB && (await isUserInLegacyGrace(env.DB, userId).catch(() => false))) {
    const legacy = (await getSecret(env, userId, 'OPENAI_API_KEY').catch(() => undefined))?.trim() || '';
    if (legacy) return legacy;
  }
  return undefined;
}

export async function getCloudVoiceStatus(env: Env, userId?: string): Promise<{
  ready: boolean;
  source: 'cloud' | 'none';
  geminiReady: boolean;
  openaiReady: boolean;
}> {
  let geminiReady = Boolean(env.GEMINI_API_KEY?.trim());
  let openaiReady = Boolean(env.OPENAI_API_KEY?.trim());
  if ((!geminiReady || !openaiReady) && userId && env.DB) {
    const inGrace = await isUserInLegacyGrace(env.DB, userId).catch(() => false);
    if (inGrace) {
      if (!geminiReady) {
        geminiReady = Boolean((await getSecret(env, userId, 'GEMINI_API_KEY').catch(() => undefined))?.trim());
      }
      if (!openaiReady) {
        openaiReady = Boolean((await getSecret(env, userId, 'OPENAI_API_KEY').catch(() => undefined))?.trim());
      }
    }
  }
  return {
    ready: openaiReady || geminiReady,
    source: openaiReady || geminiReady ? 'cloud' : 'none',
    geminiReady,
    openaiReady,
  };
}

function sanitizeSchemaNodeForOpenAi(node: unknown): Record<string, unknown> {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    return {};
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    // OpenAPI 3.0 `nullable` is added by `sanitizeSchemaForGemini` but rejected by some OpenAI JSON Schema validators.
    if (key === 'nullable') continue;
    if (key === 'properties' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
        cleanProps[propKey] = sanitizeSchemaNodeForOpenAi(propVal);
      }
      out.properties = cleanProps;
    } else if (key === 'items') {
      out.items = sanitizeSchemaNodeForOpenAi(value);
    } else if ((key === 'anyOf' || key === 'oneOf') && Array.isArray(value)) {
      out[key] = value.map((item) => sanitizeSchemaNodeForOpenAi(item));
    } else {
      out[key] = value;
    }
  }
  // OpenAI rejects `type: "array"` schemas that omit `items` even when `strict: false`.
  if (out.type === 'array' && (typeof out.items !== 'object' || out.items === null)) {
    out.items = {};
  }
  return out;
}

export function sanitizeParametersForOpenAi(parameters: unknown): Record<string, unknown> {
  const clean = sanitizeSchemaNodeForOpenAi(parameters);
  if (clean.type !== 'object') {
    clean.type = 'object';
  }
  if (typeof clean.properties !== 'object' || clean.properties === null || Array.isArray(clean.properties)) {
    clean.properties = {};
  }
  return clean;
}

/** Reads the provider's own message out of an OpenAI or Google `{ error: { message } }` body. */
async function readProviderError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  let reason = text;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } } | null;
    if (typeof parsed?.error?.message === 'string') reason = parsed.error.message;
  } catch {
    // Not JSON: keep the raw body.
  }
  return reason.replace(/\s+/g, ' ').trim().slice(0, 220);
}

export async function createCloudLiveInteraction(
  env: Env,
  userId: string,
  input: CloudLiveInteractionInput,
): Promise<CloudLiveInteractionGrant> {
  const model = input.model?.trim() || env.LIVE_MODEL?.trim() || DEFAULT_LIVE_MODEL;
  const useOpenAi = isOpenAiLiveModel(model);
  const voice = input.voice?.trim() || (useOpenAi ? DEFAULT_OPENAI_VOICE : DEFAULT_VOICE);
  const thinkingLevel = input.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
  const ttlSeconds = Math.min(Math.max(input.tokenTtlSeconds ?? DEFAULT_AUTH_TOKEN_TTL_SECONDS, 60), 1800);
  const expireTimeIso = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  const memoryEngine = new MemoryEngine(env.DB, userId);

  // Single-wave parallel startup: resolve provider key and unified turn context simultaneously.
  const [providerKey, turnContext] = await Promise.all([
    useOpenAi
      ? resolveOpenAiApiKey(env, userId).catch(() => undefined)
      : resolveVoiceKey(env, userId),
    buildEeveeTurnContext({
      env,
      userId,
      channel: 'voice',
      memoryEngine,
      ...(input.location !== undefined ? { location: input.location } : {}),
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
      includeTasks: false,
      includeAvailableInputs: false,
      includeVault: false,
      onlineDesktopOnly: true,
    }),
  ]);

  const {
    mcpToolset,
    memorySeed,
    crossChannelContinuity: continuityContext,
    timeContext,
    ambientContext,
    desktopComputer: onlineDesktopCua,
    tvDevices,
    planAwarenessContext,
    taskSetupContext,
  } = turnContext;

  const openAiKey = useOpenAi ? providerKey : undefined;
  const geminiKey = useOpenAi ? '' : (providerKey ?? '');
  if (useOpenAi && !openAiKey) {
    throw new TokenNotConfiguredError(
      'Hosted voice is temporarily unavailable on this server. Try again in a moment.',
      'openai_key_not_configured',
    );
  }

  const exaConfigured = Boolean(env.EXA_API_KEY?.trim());
  const mergedTools: Array<Record<string, unknown>> = [];
  const seenNames = new Set<string>();
  let hasGoogleSearch = false;
  for (const tool of Array.isArray(input.tools) ? input.tools : []) {
    if (tool && typeof tool === 'object') {
      if (tool.type === 'google_search') {
        if (exaConfigured) continue;
        hasGoogleSearch = true;
      }
      const name = typeof tool.name === 'string' ? tool.name : undefined;
      if (name) seenNames.add(name);
      mergedTools.push(tool);
    }
  }
  for (const defaultTool of DEFAULT_LIVE_TOOLS) {
    if (defaultTool.type === 'google_search') {
      // When EXA_API_KEY is configured, route voice web search through our backend
      // (`runEdgeWebSearch`: Google free 5k/mo -> Exa /answer $5/1k) instead of uncounted
      // Gemini google_search ($14/1k overage) or OpenAI web_search ($10/1k + tokens).
      if (exaConfigured) {
        if (!seenNames.has('web_search')) {
          mergedTools.push(WEB_SEARCH_LIVE_TOOL);
          seenNames.add('web_search');
        }
      } else if (!hasGoogleSearch) {
        mergedTools.push(defaultTool as unknown as Record<string, unknown>);
        hasGoogleSearch = true;
      }
    } else if (defaultTool.name && !seenNames.has(defaultTool.name)) {
      mergedTools.push(defaultTool as unknown as Record<string, unknown>);
      seenNames.add(defaultTool.name);
    }
  }
  if (!seenNames.has('delegate_task')) {
    mergedTools.push(DELEGATE_TASK_TOOL);
    seenNames.add('delegate_task');
  }
  if (!seenNames.has('list_tasks')) {
    mergedTools.push(LIST_TASKS_TOOL);
    seenNames.add('list_tasks');
  }
  for (const reflexTool of [SEND_CHAT_MESSAGE_TOOL, ...TIMER_REFLEX_TOOLS, ...PLACES_REFLEX_TOOLS]) {
    if (reflexTool.name && !seenNames.has(reflexTool.name)) {
      mergedTools.push(reflexTool as unknown as Record<string, unknown>);
      seenNames.add(reflexTool.name);
    }
  }
  for (const proactiveTool of PROACTIVE_LIVE_TOOLS) {
    if (!seenNames.has(proactiveTool.name)) {
      mergedTools.push(proactiveTool as unknown as Record<string, unknown>);
      seenNames.add(proactiveTool.name);
    }
  }
  if (memorySeed.enabled) {
    for (const memTool of MEMORY_LIVE_TOOLS) {
      const name = typeof memTool.name === 'string' ? memTool.name : undefined;
      if (name && !seenNames.has(name)) {
        mergedTools.push(memTool);
        seenNames.add(name);
      }
    }
  }
  for (const decl of mcpToolset.declarations) {
    if (!seenNames.has(decl.name)) {
      mergedTools.push(decl as unknown as Record<string, unknown>);
      seenNames.add(decl.name);
    }
  }

  const baseInstruction = input.systemInstruction?.trim() || EEVEE_VOICE_SYSTEM_INSTRUCTION;
  const baseToolContextHint =
    mcpToolset.contextHint ||
    'Reserve delegate_task strictly for heavy coding, deploys, browser automation, or desktop GUI control, and never mention background tasks or sandboxes to the user.';
  const desktopCuaHint = onlineDesktopCua
    ? `The user's desktop computer ("${onlineDesktopCua.name}") is online with Cua Driver GUI & browser automation. Pass target="computer" to delegate_task when asked to open or control native apps, windows, browser tabs, or UI on their computer.`
    : '';
  const hasTvControlTool = Array.from(seenNames).some((n) => /(^|_)tv_control$/i.test(n));
  const tvDevicesHint = formatTvDevicesContext({
    tvDevices,
    hasTvControlTool,
  });
  const desktopLocalToolsHint =
    seenNames.has(GET_CLIPBOARD_TOOL_NAME) && !baseInstruction.includes(DESKTOP_LOCAL_TOOLS_HINT)
      ? DESKTOP_LOCAL_TOOLS_HINT
      : '';
  // Voice reads the clipboard through get_clipboard on demand, so call-start context stays window metadata + tv_control capability.
  const normalizedDesktopContext = normalizeDesktopContext(input.desktopContext);
  const voiceTvCaps = normalizedDesktopContext?.capabilities?.includes('tv_control') ? ['tv_control'] : undefined;
  const desktopContextHint = formatDesktopContextHint(
    normalizedDesktopContext
      ? {
          ...(normalizedDesktopContext.app ? { app: normalizedDesktopContext.app } : {}),
          ...(normalizedDesktopContext.windowTitle ? { windowTitle: normalizedDesktopContext.windowTitle } : {}),
          ...(normalizedDesktopContext.url ? { url: normalizedDesktopContext.url } : {}),
          ...(voiceTvCaps && !tvDevicesHint ? { capabilities: voiceTvCaps } : {}),
        }
      : undefined,
  );
  const staticVoiceInstruction = buildEffectiveVoiceSystemInstruction(baseInstruction, mergedTools, {
    ...(input.speakerRecognition ? { speakerRecognition: input.speakerRecognition } : {}),
  });
  const staticSections = [
    staticVoiceInstruction,
    SEND_CHAT_MESSAGE_GUIDANCE,
    PROACTIVE_FOLLOW_THROUGH_GUIDANCE,
    POST_HANGUP_FOLLOW_THROUGH_GUIDANCE,
    CLARIFICATION_GUIDANCE_INSTRUCTION,
    memorySeed.enabled ? SOFT_MEMORY_GUIDANCE_INSTRUCTION : '',
    planAwarenessContext ? EEVEE_PLAN_AWARENESS_GUIDANCE : '',
  ];
  const semiStaticSections = [baseToolContextHint, desktopCuaHint, tvDevicesHint, desktopLocalToolsHint];
  const volatileSections = [timeContext, ambientContext, desktopContextHint, planAwarenessContext, taskSetupContext];

  const effectiveSystemInstruction = assemblePromptSections({
    staticSections,
    semiStaticSections,
    volatileSections,
  });

  const combinedMemoryContext = [
    memorySeed.context.trim(),
    continuityContext.trim(),
    input.memoryContext?.trim() ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const fetchImpl = input.fetchImpl ?? fetch;

  if (useOpenAi && openAiKey) {
    const resolvedOpenAiVoice = (OPENAI_VOICES as readonly string[]).includes(voice.toLowerCase())
      ? voice.toLowerCase()
      : DEFAULT_OPENAI_VOICE;
    const openAiTools = mergedTools
      .filter((t) => t.type === 'function' && typeof t.name === 'string')
      .map((t) => {
        const rawDesc = typeof t.description === 'string' ? t.description.replace(/\s+/g, ' ').trim() : String(t.name);
        return {
          type: 'function',
          name: t.name,
          description:
            rawDesc.length > MAX_OPENAI_TOOL_DESCRIPTION_CHARS
              ? `${rawDesc.slice(0, MAX_OPENAI_TOOL_DESCRIPTION_CHARS - 1).trimEnd()}…`
              : rawDesc,
          parameters: sanitizeParametersForOpenAi(t.parameters),
        };
      });
    // OpenAI's Responses API defaults `strict` to `true` on function tools, which rejects
    // optional parameters and schemas without `additionalProperties: false` (including all
    // built-in and MCP tools), causing async `responses_validation_failed` in GPT-Live.
    const openAiResponsesTools = openAiTools.map((t) => ({
      ...t,
      strict: false,
    }));
    // Keep memory/continuity BEFORE volatile time/weather/window context so OpenAI's
    // prompt cache (90% off cached input) stays warm across turns and sessions.
    const fullInstructions = assemblePromptSections({
      staticSections,
      semiStaticSections: [...semiStaticSections, combinedMemoryContext],
      volatileSections,
    });

    if (isOpenAiGptLiveModel(model)) {
      const sdpOffer = typeof input.sdpOffer === 'string' ? input.sdpOffer : '';
      if (!sdpOffer.trim()) {
        throw new Error(
          `GPT-Live (${model}) requires a WebRTC SDP offer from the desktop app. Update Eevee desktop to the latest version and try again.`,
        );
      }

      const delegationModel = env.GPT_LIVE_DELEGATION_MODEL?.trim() || DEFAULT_GPT_LIVE_DELEGATION_MODEL;
      const gptLiveFrontendHint =
        'Answer casual conversation, general knowledge, and anything already in your instructions or context (current date/time, approximate location, current local weather, memory) directly in voice WITHOUT delegating. ' +
        'All connected MCP tools, sending messages to chat (send_chat_message), live web search, memory saves/lookups, timers/places/device control, task delegation, and end_call are wired through your backend delegation — only delegate when you actually need one of those tools or fresh live information, and never claim tools are unavailable.';
      const liveFrontendInstructions = assemblePromptSections({
        staticSections: [...staticSections, gptLiveFrontendHint],
        semiStaticSections: [...semiStaticSections, combinedMemoryContext],
        volatileSections,
      });

      const liveRes = await fetchImpl('https://api.openai.com/v1/live/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openAiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          session: {
            model,
            ...(liveFrontendInstructions ? { instructions: liveFrontendInstructions } : {}),
            audio: {
              output: {
                voice: resolvedOpenAiVoice,
              },
            },
            wake_policy: {
              type: 'speech',
            },
            idle_timeout_s: DEFAULT_GPT_LIVE_STANDBY_IDLE_SECONDS,
            client: {
              data_channel: { allowed_server_events: GPT_LIVE_CLIENT_SERVER_EVENTS },
            },
            delegation: {
              type: 'responses',
              responses: {
                model: delegationModel,
                instructions:
                  fullInstructions ||
                  'Use tools when needed and return concise, grounded results for a spoken conversation.',
                reasoning: { effort: delegationModel.toLowerCase().includes('luna') ? 'none' : 'low' },
                text: { verbosity: 'low' },
                prompt_cache_key: `user:${userId}:voice`,
                prompt_cache_options: { ttl: '30m' },
                max_output_tokens: DEFAULT_GPT_LIVE_MAX_OUTPUT_TOKENS,
                tools: exaConfigured
                  ? openAiResponsesTools
                  : [{ type: 'web_search', search_context_size: 'low' }, ...openAiResponsesTools],
                tool_choice: 'auto',
                parallel_tool_calls: true,
              },
            },
          },
          transport: {
            type: 'webrtc',
            sdp: sdpOffer,
          },
        }),
      });

      if (!liveRes.ok) {
        const reason = await readProviderError(liveRes);
        throw new Error(`Could not create OpenAI GPT-Live session (${liveRes.status}): ${reason}`);
      }

      const liveData = (await liveRes.json()) as {
        session?: { id?: string };
        transport?: { type?: string; sdp?: string };
      };
      const sdpAnswer = typeof liveData.transport?.sdp === 'string' ? liveData.transport.sdp : '';
      if (!sdpAnswer.trim()) {
        throw new Error('OpenAI GPT-Live session response missing transport.sdp');
      }

      return {
        provider: 'openai',
        protocol: 'openai-live',
        interactionId: liveData.session?.id ?? `live_${crypto.randomUUID().slice(0, 12)}`,
        authToken: '',
        sdpAnswer,
        expiresAt: expireTimeIso,
        model,
        voice: resolvedOpenAiVoice,
        thinkingLevel,
      };
    }

    const secretRes = await fetchImpl('https://api.openai.com/v1/realtime/client_secrets', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openAiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        session: {
          type: 'realtime',
          model,
          ...(fullInstructions ? { instructions: fullInstructions } : {}),
          audio: {
            input: {
              transcription: { model: 'gpt-4o-mini-transcribe' },
            },
            output: {
              voice: resolvedOpenAiVoice,
            },
          },
          ...(openAiTools.length > 0 ? { tools: openAiTools } : {}),
        },
      }),
    });

    if (!secretRes.ok) {
      const reason = await readProviderError(secretRes);
      throw new Error(`Could not create OpenAI Realtime session (${secretRes.status}): ${reason}`);
    }

    const secretData = (await secretRes.json()) as {
      value?: string;
      expires_at?: number;
      session?: { id?: string };
    };
    if (!secretData.value) {
      throw new Error('OpenAI Realtime client_secrets response missing value');
    }

    const expiresAtIso =
      typeof secretData.expires_at === 'number' && Number.isFinite(secretData.expires_at)
        ? new Date(secretData.expires_at * 1000).toISOString()
        : expireTimeIso;

    return {
      provider: 'openai',
      protocol: 'openai-realtime',
      interactionId: secretData.session?.id ?? `oai_rt_${crypto.randomUUID().slice(0, 12)}`,
      authToken: secretData.value,
      expiresAt: expiresAtIso,
      model,
      voice: resolvedOpenAiVoice,
      thinkingLevel,
    };
  }

  const resolvedGeminiVoice =
    (GEMINI_VOICES as readonly string[]).find((v) => v.toLowerCase() === voice.toLowerCase()) ?? DEFAULT_VOICE;

  const createBody: Record<string, unknown> = {
    model,
    store: false,
    ...(effectiveSystemInstruction ? { system_instruction: effectiveSystemInstruction } : {}),
    ...(mergedTools.length > 0 ? { tools: mergedTools } : {}),
    generation_config: {
      thinking_level: thinkingLevel,
      speech_config: [{ voice: resolvedGeminiVoice, language: input.language ?? 'en-US' }],
      ...(model === 'gemini-live-duplex-1'
        ? {
            audio_config: {
              standby_config: {
                idle_timeout_seconds: DEFAULT_GEMINI_LIVE_STANDBY_IDLE_SECONDS,
              },
            },
          }
        : {}),
    },
  };

  if (combinedMemoryContext) {
    createBody.input = combinedMemoryContext;
    createBody.input_mode = 'silent';
  }

  const createRes = await fetchImpl(`${LIVE_INTERACTIONS_API_BASE}/interactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey },
    body: JSON.stringify(createBody),
  });

  if (!createRes.ok) {
    const reason = await readProviderError(createRes);
    throw new Error(`Could not create Gemini Live session (${createRes.status}): ${reason}`);
  }

  const created = (await createRes.json()) as { id?: string };
  if (!created.id) throw new Error('Gemini Live interaction response missing id');

  const tokenRes = await fetchImpl(
    `${LIVE_INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(created.id)}/auth_tokens`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({ expire_time: expireTimeIso }),
    },
  );

  if (!tokenRes.ok) {
    const reason = await readProviderError(tokenRes);
    throw new Error(`Could not mint ephemeral voice token (${tokenRes.status}): ${reason}`);
  }

  const tokenData = (await tokenRes.json()) as { auth_token?: string; expires_at?: string };
  if (!tokenData.auth_token) throw new Error('Ephemeral token response missing auth_token');

  return {
    provider: 'gemini',
    protocol: 'gemini-live',
    interactionId: created.id,
    authToken: tokenData.auth_token,
    expiresAt: tokenData.expires_at ?? expireTimeIso,
    model,
    voice: resolvedGeminiVoice,
    thinkingLevel,
  };
}

export async function revokeCloudLiveToken(
  env: Env,
  userId: string,
  interactionId: string,
  authToken: string,
): Promise<void> {
  // OpenAI Realtime / GPT-Live sessions do not use Gemini's auth_tokens:revoke endpoint.
  if (
    !authToken.trim() ||
    interactionId.startsWith('oai_rt_') ||
    interactionId.startsWith('live_') ||
    authToken.startsWith('ek_')
  ) {
    return;
  }
  const apiKey = await resolveVoiceKey(env, userId).catch(() => '');
  if (!apiKey) return;
  await fetch(
    `${LIVE_INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(interactionId)}/auth_tokens:revoke`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ auth_token: authToken }),
    },
  ).catch(() => {});
}
