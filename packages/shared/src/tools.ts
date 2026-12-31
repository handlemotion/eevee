import type { LiveInteractionTool } from './persona.js';
import type { SchedulingMode } from './scheduling.js';

/**
 * Whether a tool may run without asking the user first.
 *
 * Read-only lookups are NON_BLOCKING. Anything irreversible (spending money,
 * booking, sending as the user, writing outside a sandbox) is BLOCKING and
 * must pass through the confirmation gate with an idempotency key.
 */
export type ToolEffect = 'NON_BLOCKING' | 'BLOCKING';

export type ToolName =
  | 'save_memory'
  | 'search_memory'
  | 'set_timer'
  | 'list_timers'
  | 'cancel_timer'
  | 'find_places'
  | 'get_travel_time'
  | 'tv_control'
  | 'media_control'
  | 'home_control'
  | 'send_chat_message'
  | 'delegate_task'
  | 'prepare_order'
  | 'place_order'
  | 'send_email'
  | (string & {});

/** A JSON Schema object, as MCP expects for a tool input. */
export type JsonSchema = Record<string, unknown>;

export interface ToolDefinition<Input = unknown, Output = unknown> {
  name: ToolName;
  description: string;
  effect: ToolEffect;
  inputSchema: JsonSchema;
  /**
   * True when a successful call can be repeated with the same idempotency key
   * without a second side effect. BLOCKING tools must set this.
   */
  idempotent?: boolean;
  /** Short label shown in the confirmation prompt, e.g. "Order ramen". */
  confirmationLabel?: string;
  /**
   * True when a call can outlive one turn (delegate_task). The transport
   * accepts it immediately and delivers the result later.
   */
  longRunning?: boolean;
  /** Only used by type inference; never read at runtime. */
  readonly __input?: Input;
  readonly __output?: Output;
}

export interface ToolInvocation<Input = unknown> {
  /** Correlation id from the live session function_call. */
  callId: string;
  toolName: ToolName;
  input: Input;
  /** Live session that asked for the call, when there is one. */
  sessionId?: string;
  /**
   * Required for BLOCKING tools. Derived from the concrete action so a retry
   * of the same intent cannot execute twice.
   */
  idempotencyKey?: string;
  /**
   * The confirmation the human already approved. Without it a BLOCKING tool
   * stops at the gate and returns pending_confirmation.
   */
  confirmationId?: string;
}

export type ToolResultStatus =
  | 'ok'
  | 'error'
  | 'pending_confirmation'
  | 'denied'
  | 'replayed';

export interface ToolResult<Output = unknown> {
  callId: string;
  toolName: ToolName;
  status: ToolResultStatus;
  output?: Output;
  error?: { code: string; message: string };
  /** How this result should reach the user when it returns later. */
  scheduling: SchedulingMode;
  /** Set when the call stopped at the confirmation gate. */
  confirmationId?: string;
  /** True when the result was served from an earlier identical call. */
  idempotencyKey?: string;
}

/** What an MCP client sees when it lists tools. */
export interface McpToolDescriptor {
  name: ToolName;
  description: string;
  inputSchema: JsonSchema;
  annotations?: {
    /** Maps onto MCP's readOnlyHint / destructiveHint vocabulary. */
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
  };
}

// ---------------------------------------------------------------------------
// Fast Everyday Reflex Tools (Timers, Places/Traffic, Media, Smart Home)
// ---------------------------------------------------------------------------

export const SET_TIMER_TOOL: LiveInteractionTool = {
  type: 'function',
  name: 'set_timer',
  description:
    'Instantly set a countdown timer (e.g. "set a 10-minute timer for pasta", "90 second timer", "timer for 1 hour 15 minutes"). Plays a native desktop chime and notification when done. Always call inline — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {
      durationSeconds: {
        type: 'number',
        description: 'Countdown duration in seconds (1 to 86400). Use this or durationMinutes.',
      },
      durationMinutes: {
        type: 'number',
        description: 'Countdown duration in minutes (e.g. 5, 10, 0.5).',
      },
      duration: {
        type: 'string',
        description: 'Optional human duration string such as "10m", "1h 30m", "90s", or "2:30".',
      },
      label: {
        type: 'string',
        description: 'Optional short label (e.g. "Pasta", "Laundry", "Tea").',
      },
    },
  },
};

export const LIST_TIMERS_TOOL: LiveInteractionTool = {
  type: 'function',
  name: 'list_timers',
  description:
    'List all currently active countdown timers with their labels and remaining time. Always call inline — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {},
  },
};

export const CANCEL_TIMER_TOOL: LiveInteractionTool = {
  type: 'function',
  name: 'cancel_timer',
  description:
    'Cancel an active countdown timer by id, by label ("cancel the pasta timer"), or cancel all active timers (`all: true`). Always call inline — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {
      timerId: {
        type: 'string',
        description: 'Timer ID from list_timers.',
      },
      label: {
        type: 'string',
        description: 'Optional timer label to match (e.g. "pasta").',
      },
      all: {
        type: 'boolean',
        description: 'Set true to cancel all active timers.',
      },
    },
  },
};

export const TIMER_REFLEX_TOOLS: readonly LiveInteractionTool[] = [
  SET_TIMER_TOOL,
  LIST_TIMERS_TOOL,
  CANCEL_TIMER_TOOL,
] as const;

export const TIMER_REFLEX_TOOL_NAMES = new Set<string>(['set_timer', 'list_timers', 'cancel_timer']);

export function isTimerReflexToolName(name: string): boolean {
  return TIMER_REFLEX_TOOL_NAMES.has(name);
}

export const FIND_PLACES_TOOL: LiveInteractionTool = {
  type: 'function',
  name: 'find_places',
  description:
    'Fast inline lookup for nearby open restaurants, coffee shops, pharmacies, or other places ("ramen open near me", "good coffee in Roma Norte"). Automatically uses the user\'s approximate location when `near` is omitted. Always call inline — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'What to look for (e.g. "ramen", "24 hour pharmacy", "specialty coffee").',
      },
      near: {
        type: 'string',
        description: 'Optional neighborhood, city, or address. Omit to use the user\'s current approximate location.',
      },
      openNow: {
        type: 'boolean',
        description: 'Set true ONLY when the user asks for places currently open right now (defaults to false so daytime/future spots are not filtered out at night).',
      },
      limit: {
        type: 'integer',
        description: 'Max places to return (1 to 8, default 4).',
      },
    },
    required: ['query'],
  },
};

export const GET_TRAVEL_TIME_TOOL: LiveInteractionTool = {
  type: 'function',
  name: 'get_travel_time',
  description:
    'Fast inline live travel time / ETA and distance lookup with current traffic ("how long to Polanco right now?", "walking time to Parque México", "ETA to the airport"). Automatically uses the user\'s approximate location as origin when omitted. Always call inline — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {
      destination: {
        type: 'string',
        description: 'Destination neighborhood, place name, or address (e.g. "Polanco", "AICM Terminal 2").',
      },
      origin: {
        type: 'string',
        description: 'Optional starting point. Omit to use the user\'s current approximate location.',
      },
      mode: {
        type: 'string',
        enum: ['driving', 'walking', 'transit', 'bicycling'],
        description: 'Travel mode (defaults to "driving").',
      },
      liveTraffic: {
        type: 'boolean',
        description: 'Set false for general non-live distance/time estimates without current traffic (defaults to true for live driving ETAs).',
      },
    },
    required: ['destination'],
  },
};

export const PLACES_REFLEX_TOOLS: readonly LiveInteractionTool[] = [
  FIND_PLACES_TOOL,
  GET_TRAVEL_TIME_TOOL,
] as const;

export const PLACES_REFLEX_TOOL_NAMES = new Set<string>(['find_places', 'get_travel_time']);

export function isPlacesReflexToolName(name: string): boolean {
  return PLACES_REFLEX_TOOL_NAMES.has(name);
}

export const MEDIA_CONTROL_TOOL_NAME = 'media_control';

export const MEDIA_CONTROL_TOOL: LiveInteractionTool = {
  type: 'function',
  name: MEDIA_CONTROL_TOOL_NAME,
  description:
    'Instant local desktop media & audio control: play, pause, play_pause, next, previous, stop, now_playing, play_query (play a song/artist/playlist on Spotify or Apple Music), and system/player volume (volume_up, volume_down, set_volume, mute, unmute). Always call inline — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'play_pause',
          'play',
          'pause',
          'next',
          'previous',
          'stop',
          'now_playing',
          'play_query',
          'volume_up',
          'volume_down',
          'set_volume',
          'mute',
          'unmute',
        ],
        description: 'Media or audio action to execute locally.',
      },
      app: {
        type: 'string',
        enum: ['auto', 'spotify', 'apple_music', 'system'],
        description: 'Optional target player ("auto" detects the active Spotify/Apple Music player).',
      },
      query: {
        type: 'string',
        description: 'Song, artist, album, playlist, or Spotify URI when action="play_query".',
      },
      volume: {
        type: 'number',
        minimum: 0,
        maximum: 100,
        description: 'Volume percentage 0-100 when action="set_volume".',
      },
      step: {
        type: 'number',
        minimum: 1,
        maximum: 50,
        description: 'Optional step size for volume_up / volume_down (default 10).',
      },
    },
    required: ['action'],
  },
};

export const HOME_CONTROL_TOOL_NAME = 'home_control';

export const SEND_CHAT_MESSAGE_TOOL_NAME = 'send_chat_message';

export const SEND_CHAT_MESSAGE_TOOL: LiveInteractionTool = {
  type: 'function',
  name: SEND_CHAT_MESSAGE_TOOL_NAME,
  description:
    'Send a message directly to the user in their Eevee web/desktop chat during a voice call (e.g. "send it to me through chat", "drop that link in chat", "put those options in chat", "text me that in chat", "mándamelo por el chat"). By default, chat Eevee composes and formats the message using all chat Eevee rules (brief, casual, plain text, clickable links, and access to chat tools if needed) and posts it live into the chat stream. Always call inline — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        description:
          'What to send to the user in chat — include all concrete details, URLs, addresses, phone numbers, lists, drafts, or answers from the call (or what the user asked you to look up and send in chat).',
      },
      context: {
        type: 'string',
        description:
          'Optional brief context from the voice call (e.g. what the user asked for or what you were discussing) so the chat message reads naturally.',
      },
      verbatim: {
        type: 'boolean',
        description:
          'Optional. Set true ONLY when the user wants exact raw copy-paste text (like a single bare URL, code snippet, or exact quote) sent without rewriting. Defaults to false (composed under chat Eevee rules).',
      },
    },
    required: ['content'],
  },
};

export const HOME_CONTROL_TOOL: LiveInteractionTool = {
  type: 'function',
  name: HOME_CONTROL_TOOL_NAME,
  description:
    'Instant local LAN smart-home control for configured Philips Hue bridges or Home Assistant instances: list_devices/status, turn_on, turn_off, toggle, set_brightness, or activate a scene. Always call inline — never use delegate_task.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['status', 'list_devices', 'turn_on', 'turn_off', 'toggle', 'set_brightness', 'activate_scene'],
        description: 'Smart-home action to perform.',
      },
      target: {
        type: 'string',
        description: 'Light, room, switch, entity ID, or scene name (e.g. "living room", "desk lamp", "relax").',
      },
      brightness: {
        type: 'number',
        minimum: 0,
        maximum: 100,
        description: 'Brightness percentage 0-100 when action="set_brightness" or "turn_on".',
      },
    },
    required: ['action'],
  },
};

export const MAX_TIMER_DURATION_SECONDS = 24 * 60 * 60; // 24 hours

/**
 * Parses a human or numeric timer duration from tool arguments into whole seconds.
 * Accepts `durationSeconds`, `durationMinutes`, `seconds`, `minutes`, `hours`,
 * or a `duration` string like `"10m"`, `"1h 30m"`, `"90s"`, `"10 minutes"`, `"2:30"`.
 */
export function parseTimerDurationSeconds(args: Record<string, unknown>): number | null {
  let totalSeconds = 0;
  let foundNumeric = false;

  const readPosNum = (val: unknown): number | undefined => {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
    if (typeof val === 'string' && val.trim() !== '') {
      const n = Number(val.trim());
      if (Number.isFinite(n) && n > 0) return n;
    }
    return undefined;
  };

  const hours = readPosNum(args.durationHours ?? args.hours);
  const mins = readPosNum(args.durationMinutes ?? args.minutes ?? args.inMinutes);
  const secs = readPosNum(args.durationSeconds ?? args.seconds ?? args.inSeconds);

  if (hours !== undefined) {
    totalSeconds += hours * 3600;
    foundNumeric = true;
  }
  if (mins !== undefined) {
    totalSeconds += mins * 60;
    foundNumeric = true;
  }
  if (secs !== undefined) {
    totalSeconds += secs;
    foundNumeric = true;
  }

  if (!foundNumeric && typeof args.duration === 'string' && args.duration.trim()) {
    const raw = args.duration.trim().toLowerCase();
    // Support mm:ss or hh:mm:ss
    const colonParts = raw.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
    if (colonParts) {
      if (colonParts[3] !== undefined) {
        totalSeconds =
          Number(colonParts[1]) * 3600 + Number(colonParts[2]) * 60 + Number(colonParts[3]);
      } else {
        totalSeconds = Number(colonParts[1]) * 60 + Number(colonParts[2]);
      }
      foundNumeric = totalSeconds > 0;
    } else {
      const unitRe = /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/g;
      let match: RegExpExecArray | null;
      while ((match = unitRe.exec(raw)) !== null) {
        const value = Number(match[1]);
        const unit = match[2] ?? '';
        if (!Number.isFinite(value) || value <= 0) continue;
        if (unit.startsWith('h')) totalSeconds += value * 3600;
        else if (unit.startsWith('m')) totalSeconds += value * 60;
        else totalSeconds += value;
        foundNumeric = true;
      }
      if (!foundNumeric) {
        const bare = readPosNum(raw);
        if (bare !== undefined) {
          totalSeconds = bare;
          foundNumeric = true;
        }
      }
    }
  }

  if (!foundNumeric || !Number.isFinite(totalSeconds) || totalSeconds < 1) {
    return null;
  }
  return Math.min(MAX_TIMER_DURATION_SECONDS, Math.round(totalSeconds));
}

/** Formats a duration in seconds into a crisp human string (e.g. `"10m"`, `"1h 15m"`, `"45s"`). */
export function formatTimerDuration(seconds: number): string {
  const clamped = Math.max(0, Math.round(seconds));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return parts.join(' ');
}
