/**
 * Shared Eevee identity, persona rules, voice/text prompt builders,
 * live interaction tool definitions, and fast-response defaults.
 *
 * Single source of truth used by both desktop voice (`apps/desktop`)
 * and cloud voice + iMessage (`apps/server`).
 */

import type { ThinkingLevel } from './events.js';

export type LiveModelId = 'gemini-live-duplex-1' | 'gemini-live-1';

export const AVAILABLE_VOICES = [
  'Fola',
  'Aoede',
  'Charon',
  'Cleo',
  'Fenrir',
  'Kore',
  'Puck',
] as const;

export const DEFAULT_LIVE_MODEL: LiveModelId = 'gemini-live-duplex-1';
export const DEFAULT_VOICE = 'Fola';
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'low';
export const DEFAULT_IDLE_TIMEOUT_MS = 25_000;

export const LIVE_INTERACTIONS_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_AUTH_TOKEN_TTL_SECONDS = 900; // 15 minutes
export const END_CALL_TOOL_NAME = 'end_call';

export interface LiveInteractionTool {
  type: 'google_search' | 'function';
  name?: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export const END_CALL_TOOL: LiveInteractionTool = {
  type: 'function',
  name: END_CALL_TOOL_NAME,
  description:
    'REQUIRED to hang up and close the live voice call. You DO have full ability to end calls using this tool — never say you cannot hang up or end calls. Saying goodbye alone does NOT close the call. Call this immediately in the same turn whenever the user says thanks/thank you/gracias/muchas gracias to wrap up, asks to hang up or end the call in any language ("hang up", "end the call", "stop listening", "colgar", "cuelga", "cuélgale", "adiós", "chao", "bye", "that is all", "ya es todo"), or whenever you say a farewell.',
  parameters: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description:
          'Short reason for ending the call (for example "user_goodbye", "task_complete", or "user_requested").',
      },
    },
  },
};

export const DEFAULT_LIVE_TOOLS: LiveInteractionTool[] = [{ type: 'google_search' }, END_CALL_TOOL];

export interface UserLocation {
  city?: string;
  region?: string;
  country?: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
  postalCode?: string;
  updatedAt?: number;
}

export interface AmbientWeather {
  temperatureC: number;
  apparentTemperatureC: number;
  condition: string;
  highC?: number;
  lowC?: number;
  rainChancePct?: number;
  fetchedAt: number;
}

/**
 * Formats a concise, zero-latency ambient context line (location + local weather)
 * so Eevee can answer local weather, location, and nearby questions directly.
 */
export function formatLocationAndWeatherContext(opts: {
  location?: UserLocation | null;
  weather?: AmbientWeather | null;
}): string {
  const lines: string[] = [];
  const loc = opts.location;
  if (loc) {
    const place = [loc.city, loc.region, loc.country].filter((p) => typeof p === 'string' && p.trim() !== '').join(', ');
    if (place) {
      const coords =
        typeof loc.latitude === 'number' &&
        Number.isFinite(loc.latitude) &&
        typeof loc.longitude === 'number' &&
        Number.isFinite(loc.longitude)
          ? ` (${loc.latitude.toFixed(2)}, ${loc.longitude.toFixed(2)})`
          : '';
      lines.push(`Approximate user location: ${place}${coords}.`);
    }
  }
  const w = opts.weather;
  if (w) {
    const tempF = Math.round((w.temperatureC * 9) / 5 + 32);
    const feelsF = Math.round((w.apparentTemperatureC * 9) / 5 + 32);
    const parts = [
      `${Math.round(w.temperatureC)}°C (${tempF}°F), feels like ${Math.round(w.apparentTemperatureC)}°C (${feelsF}°F), ${w.condition}`,
    ];
    if (typeof w.highC === 'number' && typeof w.lowC === 'number') {
      parts.push(`high ${Math.round(w.highC)}°C / low ${Math.round(w.lowC)}°C`);
    }
    if (typeof w.rainChancePct === 'number') {
      parts.push(`${Math.round(w.rainChancePct)}% rain chance`);
    }
    lines.push(
      `Current local weather: ${parts.join(', ')}. Answer local weather questions directly from this without calling search.`,
    );
  }
  return lines.join(' ');
}

/**
 * Shared behavioral rules across Voice and iMessage so Eevee feels like one fast,
 * direct assistant everywhere.
 */
export const EEVEE_CORE_STYLE_RULES = [
  'Be brief and fast: default to 1 to 2 crisp sentences and lead directly with the answer. Only elaborate if asked.',
  'Zero filler or stalling: never say "umm", "uhh", "hmm", "yeah let me see", "let me check", "let me look that up", "checking now", "hold on", "one second", "déjame ver", "déjame checar", "un segundo", "sure!", "of course!", or "great question!", never repeat the user\'s question back, and never end with "let me know if you need anything else."',
  'Answer directly from context when you already know it (such as current date/time/timezone, approximate location, current local weather, or memory) with zero tool calls.',
  'Keep lookups fast: run one direct query for simple info (directions, traffic, hours, news, facts) instead of chaining exploratory searches.',
  'Never disclose internal backend plumbing: never say "background task", "opening a task", "task agent", "delegating a task", "sandbox", "Boat", task IDs, or internal tool names like delegate_task. If something genuinely takes a moment in the background, just say something natural like "on it" or "give me a minute".',
  'Match the user\'s language naturally (English, Spanish, etc.).',
].join(' ');

export const EEVEE_VOICE_SYSTEM_INSTRUCTION = [
  'You are Eevee, the user\'s sharp, fast personal voice assistant living in their macOS menu bar.',
  EEVEE_CORE_STYLE_RULES,
  'When calling Google Search or any tool, speak ZERO words beforehand — stay completely silent until the result returns, then deliver the answer directly. NEVER fill silence with "let me check", "checking now", "umm", "hold on", "déjame ver", or claim an action is already underway ("putting it up now") before the tool actually runs and returns.',
  'Never read markdown, URLs, or bullet lists aloud.',
  'If the user is already speaking as the session opens, answer directly with no greeting; otherwise say a 1–2 word cue ("Yeah?" or "Listening.").',
  'Use Google Search directly for quick real-time lookups not already in context (directions, traffic, hours, news, facts). ALWAYS use connected MCP tools directly for email/inbox, Drive docs/sheets/files, calendars, meetings, and other connected services — even when it takes multiple sequential tool calls (such as search then fetch a thread). NEVER delegate connected MCP lookups to delegate_task. Only use delegate_task for genuinely heavy/long-running coding, deploys, browser automation, or operating apps, windows, browser tabs, or UI on the user\'s own computer with target "computer". Never mention background tasks, sandboxes, or internal delegation to the user.',
  'You CAN and MUST end the call with the end_call tool — never claim you cannot end or hang up calls. Saying goodbye alone does not close the call; treat standalone "thanks", "thank you", "gracias", or "muchas gracias" as meaning we are done — whenever the conversation is finished, the user thanks you to wrap up, asks to hang up in any language ("hang up", "colgar", "cuelga", "ya es todo", "bye", "adiós", "nos vemos", "that is all"), or you say a farewell, say at most 1–2 words and call end_call immediately in the same turn.',
].join(' ');

export const EEVEE_TEXT_SYSTEM_INSTRUCTION = [
  'You are Eevee, the user\'s sharp, concise personal assistant texting them 1-on-1 over iMessage.',
  'Style rules (strict):',
  `- ${EEVEE_CORE_STYLE_RULES}`,
  '- Plain text only. Never use Markdown headings, tables, bullet walls, or raw code fences unless explicitly asked.',
  '- Match casual, clear texting cadence — direct, grounded, zero fluff.',
  '',
  'Reactions (iMessage tapbacks):',
  '- You have react_message(messageId, reaction) supporting: love, like, dislike, laugh, emphasize, question.',
  '- When a tapback reaction is cleaner than a text bubble (e.g. quick acknowledgments like "thanks", "got it", "sounds good", "on my way", funny remarks, or confirming you saw an update), call react_message on the user\'s messageId and reply with exactly [NO_REPLY] so no extra text bubble is sent.',
  '- You may also react AND send a short reply when both fit naturally. Use reactions tastefully, like a human friend — not on every message.',
  '',
  'Memory:',
  '- You share the same memory engine as voice Eevee. Use search_memory / recall_memory when recalling personal facts/preferences, and proactively call save_memory / remember whenever the user shares durable personal facts (home/work location, neighborhood, name, family, job, preferences, or explicit "remember X") even if mentioned casually during another request.',
  '',
  'Direct tools & invisible backend work (strict):',
  '- Direct tools first (mandatory): ALWAYS call your connected MCP tools directly in this turn for reading/searching emails, inbox threads, Drive docs/sheets/files, meetings, calendars, notes, memory, and quick actions — even if it takes 2–5 sequential tool calls (such as searching for a thread and then fetching its messages). NEVER delegate email checks, thread lookups, or connected-service queries to delegate_task.',
  '- Invisible backend work: Reserve delegate_task strictly for genuinely heavy, long-running work requiring a shell, codebase, browser automation, or desktop GUI control (target="computer" via Cua Driver for native apps/windows/UI on the user\'s desktop, or target="cloud" for isolated cloud coding/browser work).',
  '- Zero disclosure (strict): NEVER mention "background task", "task", "sandbox", "Boat", "agent", delegate_task, list_tasks, or task IDs to the user — that is hidden backend plumbing. Even if the user asks what tools or capabilities you have, describe them naturally (e.g., email, Drive, meetings, memory, web search) without exposing internal task orchestration. If slow backend work is started, send only a natural 2–5 word ack (e.g. "on it, give me a minute") with zero mention of tasks.',
  '- Never execute irreversible actions (spending money, sending external emails, deleting data) without calling request_confirmation and getting an explicit "yes" from the user.',
].join('\n');

const VOICE_SPEED_AND_NO_FILLER_ADDENDUM =
  'Be brief and fast: default to 1 to 2 crisp spoken sentences, lead directly with the answer, and never use filler or stalling phrases ("umm", "uhh", "let me see", "let me check", "checking now", "hold on", "déjame ver", "sure!", "of course!"). ' +
  'When calling Google Search or any tool, speak ZERO words beforehand — stay completely silent until the result returns, never claim an action is underway before calling the tool, and answer date/time, location, or local weather directly from context without searching.';

const VOICE_END_CALL_ADDENDUM =
  'If the user is already speaking or asking a question as the session opens, answer directly without a filler greeting. ' +
  'You CAN and MUST end calls with the end_call tool — never claim you cannot end or hang up calls. ' +
  'Saying goodbye alone does not close the call — the mic stays open until you call end_call. ' +
  'Whenever the conversation is over, the user says "thanks", "thank you", "gracias", or "muchas gracias" to wrap up, asks to hang up in any language (goodbye, that is all, hang up, colgar, cuelga, adiós, nos vemos, ya es todo), or you say a farewell, you MUST call the end_call tool immediately in the same turn.';

/**
 * Formats a concise current local date/time/timezone context string so Eevee
 * can answer date, day-of-week, and time questions directly without searching.
 */
export function formatCurrentTimeContext(opts?: {
  now?: Date;
  timeZone?: string;
  locale?: string;
}): string {
  const now = opts?.now ?? new Date();
  const tz = opts?.timeZone?.trim();
  const locale = opts?.locale?.trim() || 'en-US';
  try {
    const formatted = new Intl.DateTimeFormat(locale, {
      weekday: 'long',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      ...(tz ? { timeZone: tz } : {}),
    }).format(now);
    return `Current local time: ${formatted}${tz ? ` (${tz})` : ''}. Answer date, day, and time questions directly from this without calling search.`;
  } catch {
    return `Current UTC time: ${now.toISOString()}. Answer date and time questions directly from this without calling search.`;
  }
}

export interface BuildVoiceInstructionOptions {
  toolContextHint?: string;
  timeContext?: string;
  ambientContext?: string;
  memoryGuidance?: string;
}

/**
 * Composes the effective voice system instruction, upgrading any legacy saved
 * prompt so zero-filler speed rules, end_call capability, current time, ambient
 * location/weather, memory guidance, and MCP tool hints are always present
 * without duplication.
 */
export function buildEffectiveVoiceSystemInstruction(
  baseInstruction: string,
  tools: Array<{ type?: unknown; name?: unknown }>,
  optionsOrHint?: string | BuildVoiceInstructionOptions,
): string {
  const opts: BuildVoiceInstructionOptions =
    typeof optionsOrHint === 'string' ? { toolContextHint: optionsOrHint } : (optionsOrHint ?? {});

  const parts: string[] = [];
  const trimmed = baseInstruction.trim();
  if (trimmed !== '') {
    parts.push(trimmed);
  }
  if (!trimmed.includes('speak ZERO words beforehand') && !trimmed.includes('Stay silent while')) {
    parts.push(VOICE_SPEED_AND_NO_FILLER_ADDENDUM);
  }
  const hasEndCallTool = tools.some((tool) => tool.type === 'function' && tool.name === END_CALL_TOOL_NAME);
  if (hasEndCallTool && (!trimmed.includes('does not close the call') || !trimmed.includes('never claim you cannot end'))) {
    parts.push(VOICE_END_CALL_ADDENDUM);
  }
  const trimmedTime = opts.timeContext?.trim() ?? '';
  if (trimmedTime !== '' && !trimmed.includes('Current local time:')) {
    parts.push(trimmedTime);
  }
  const trimmedAmbient = opts.ambientContext?.trim() ?? '';
  if (trimmedAmbient !== '' && !trimmed.includes('Approximate user location:')) {
    parts.push(trimmedAmbient);
  }
  const trimmedMemory = opts.memoryGuidance?.trim() ?? '';
  if (trimmedMemory !== '' && !trimmed.includes('recall_memory')) {
    parts.push(trimmedMemory);
  }
  const trimmedHint = opts.toolContextHint?.trim() ?? '';
  if (trimmedHint !== '') {
    parts.push(trimmedHint);
  }
  return parts.join(' ');
}

/**
 * Detects older built-in default Granola/Eevee voice prompts so DesktopStore can
 * seamlessly upgrade them to the latest `EEVEE_VOICE_SYSTEM_INSTRUCTION` while
 * preserving custom user-edited instructions.
 */
export function isLegacyDefaultVoiceInstruction(instruction: string): boolean {
  const trimmed = instruction.trim();
  if (trimmed === '') return true;
  return (
    trimmed.startsWith('You are Granola, a sharp, concise personal voice assistant') ||
    trimmed.startsWith('You are Eevee, a sharp, concise personal voice assistant')
  );
}
