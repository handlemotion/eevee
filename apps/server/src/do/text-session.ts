/**
 * Persistent per-user TextSession Durable Object (SQLite-backed).
 *
 * Owns Eevee's 1-on-1 iMessage text identity (separate from TaskCoordinator):
 * - 800ms inbound burst coalescing so rapid texts fold into one turn.
 * - Real-time WebSocket push to the in-box bridge (with HTTP poll fallback).
 * - Immediate Inkbox typing indicator + 4.5s heartbeat refresh while thinking.
 * - 1 persistent Boat.dev chat sandbox per user (sleep/wake fallback when no edge Gemini key is set):
 *     - 10-minute idle auto-stop with graceful bridge drain (no orphan `agy` processes).
 *     - 15-minute Boat safety TTL ceiling above the 10-minute idle timer.
 *     - 10-day stopped-disk retention touch so Boat's 14-day cleanup never evicts the disk.
 * - Direct edge Gemini `:generateContent` loop with Cloud MCP tool calls and persisted
 *   conversation history (`conversation_messages`) for instant multi-turn replies.
 * - Shared MemoryEngine seeding on turn start + async reflection ingest after turns.
 * - Synthesized, non-disclosing completion delivery from TaskCoordinator without exposing tasks.
 */

import { EEVEE_TEXT_SYSTEM_INSTRUCTION, secretRef, stripChatMarkdown } from '@eevee/shared';
import { DurableObject } from 'cloudflare:workers';
import { ANTIGRAVITY_TOKEN } from '../antigravity/sign-in.js';
import { getBoatAuthStatus, userBoatKey } from '../boat/auth.js';
import { BOAT_READY_STATES, BoatClient } from '../boat/client.js';
import { buildAmbientContextStrings, fetchFastWeather, loadUserLocation } from '../context/ambient.js';
import type { Env } from '../env.js';
import { createInputRequest, InputError } from '../inputs/store.js';
import { mintBridgeToken } from '../imessage/bridge-auth.js';
import { buildChatBridgeLaunchScript, EEVEE_BRIDGE_DRAIN_SCRIPT } from '../imessage/bridge-script.js';
import {
  COALESCE_MS,
  DEFAULT_CHAT_MODEL,
  FALLBACK_EDGE_CHAT_MODEL,
} from '../imessage/constants.js';
import {
  buildGeminiContents,
  resolveEdgeGeminiModel,
  runEdgeChatTurn,
  runEdgeWebSearch,
  synthesizeTaskCompletionReply,
  toGeminiRestSchema,
  type ConversationMessage,
  type GeminiFunctionDeclaration,
} from '../imessage/edge-chat.js';
import { InkboxClient, normalizeInkboxReaction } from '../imessage/inkbox.js';
import { buildChatTurnPrompt, resolveBridgeReply } from '../imessage/persona.js';
import { resolveOpenAiApiKey, resolveVoiceKey } from '../live/interactions.js';
import { resolveCloudWorkerForUser } from '../tasks/cloud-worker.js';
import {
  buildTaskMcpConfig,
  callCloudMcpTool,
  createMcpTurnExecutor,
  listConnectedMcpSources,
} from '../mcp/store.js';
import { userChatGptAccessToken } from '../openai/chatgpt-auth.js';
import { DEFAULT_CHATGPT_MODEL, runChatGptResponsesTurn } from '../openai/responses-chat.js';
import { formatOpenLoopsForPulse, maybeConsolidateChatTurns } from '../memory/chat-consolidation.js';
import { MemoryEngine } from '../memory/engine.js';
import type { SessionTranscriptTurn } from '../memory/types.js';
import {
  CLARIFICATION_GUIDANCE_INSTRUCTION,
  executeMemoryTool,
  isMemoryToolName,
  MEMORY_LIVE_TOOLS,
  SOFT_MEMORY_GUIDANCE_INSTRUCTION,
} from '../memory/tools.js';
import { evaluateInlineDelegationRedirect, selectAdaptiveThinkingLevel } from '../chat/routing.js';
import {
  assemblePromptSections,
  buildEeveeTurnContext,
  captureObviousEntitiesFromTurn,
  formatActiveTasksContext,
  formatVaultMetadataContext,
} from '../chat/turn-context.js';
import {
  computeNextCheckDelayMs,
  deliverDueDirectReminders,
  detectAmbientPulseWindow,
  isPhysicalEventLocation,
  isZeroLlmReminder,
  runProactiveCheck,
  type ConnectedMcpSource,
  type LeaveNowEvent,
  type LeaveNowTravelEstimate,
} from '../proactive/engine.js';
import { isReadOnlyCandidate } from '../proactive/mcp-generic.js';
import { resolveProactiveModelAdapter } from '../proactive/model.js';
import { DurableObjectProactiveStorage } from '../proactive/sql-storage.js';
import {
  buildWatchRecordFromInput,
  formatActiveWatchesContext,
  formatRecentProactiveContext,
  PROACTIVE_FOLLOW_THROUGH_GUIDANCE,
  PROACTIVE_LIVE_TOOLS,
} from '../proactive/tools.js';
import type { ProactiveAlertStatus, ProactiveDeliveryPayload, ProactiveRunSummary } from '../proactive/types.js';
import { executeGetTravelTime } from '../reflex/places.js';
import { getSecret } from '../secrets.js';
import { normalizeAccountSettings, parseSettingsJson } from '../settings.js';
import { broadcastInputRequestUpdated } from '../tasks/notify.js';

export { COALESCE_MS, DEFAULT_CHAT_MODEL };
export const IDLE_STOP_MS = 10 * 60_000; // 10 minutes
export const TYPING_HEARTBEAT_MS = 4_500; // 4.5 seconds typing indicator refresh
export const TURN_TIMEOUT_MS = 150_000; // 2.5 min DO safety ceiling above bridge's 120s timeout
export const RETENTION_REFRESH_MS = 10 * 86_400_000; // 10 days (inside Boat's 14-day stopped-disk window)
export const SANDBOX_SAFETY_TTL_SECONDS = 15 * 60; // 15 min hard Boat auto-stop safety net

type BoxState = 'sleeping' | 'waking' | 'warm' | 'draining';

type SessionRow = {
  [key: string]: SqlStorageValue;
  userId: string;
  sandboxId: string | null;
  conversationId: string | null;
  state: BoxState;
  lastActivityAt: number;
  coalesceAt: number | null;
  idleDeadlineAt: number | null;
  retentionRefreshAt: number | null;
  lastTypingAt: number | null;
  activeTurnId: string | null;
  turnDeadlineAt: number | null;
  lastBridgePollAt: number | null;
  reactedTurnId: string | null;
  proactiveNextCheckAt: number | null;
  lastProactiveCheckAt: number | null;
};

interface SessionStatePatch {
  sandboxId?: string | null;
  conversationId?: string | null;
  state?: BoxState;
  lastActivityAt?: number;
  coalesceAt?: number | null;
  idleDeadlineAt?: number | null;
  retentionRefreshAt?: number | null;
  lastTypingAt?: number | null;
  activeTurnId?: string | null;
  turnDeadlineAt?: number | null;
  lastBridgePollAt?: number | null;
  reactedTurnId?: string | null;
  proactiveNextCheckAt?: number | null;
  lastProactiveCheckAt?: number | null;
}

type BufferedMsg = {
  [key: string]: SqlStorageValue;
  id: string;
  text: string;
  mediaUrls: string;
  receivedAt: number;
};

type PendingTurn = {
  [key: string]: SqlStorageValue;
  turnId: string;
  prompt: string;
  userText: string;
  model: string | null;
  status: 'queued' | 'claimed' | 'done' | 'failed';
  createdAt: number;
  claimedAt: number | null;
};

interface ChannelRow {
  userId: string;
  identityId: string;
  allowedPhone: string;
  conversationId: string | null;
  sandboxId: string | null;
  model: string | null;
  enabled: number;
  bridgeEpoch: number;
}

export class TextSession extends DurableObject<Env> {
  private initialized = false;
  private edgeTurnInFlight = false;
  private proactiveCheckInFlight = false;
  private proactiveStorage: DurableObjectProactiveStorage | null = null;

  private getProactiveStorage(): DurableObjectProactiveStorage {
    if (!this.proactiveStorage) {
      this.proactiveStorage = new DurableObjectProactiveStorage(this.ctx.storage.sql);
    }
    this.proactiveStorage.ensureSchema();
    return this.proactiveStorage;
  }

  private ensureSchema(): void {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      create table if not exists session_state (
        id integer primary key check (id = 1),
        user_id text not null,
        sandbox_id text,
        conversation_id text,
        state text not null default 'sleeping',
        last_activity_at integer not null default 0,
        coalesce_at integer,
        idle_deadline_at integer,
        retention_refresh_at integer,
        last_typing_at integer,
        active_turn_id text,
        turn_deadline_at integer,
        last_bridge_poll_at integer,
        reacted_turn_id text,
        proactive_next_check_at integer,
        last_proactive_check_at integer
      );
      create table if not exists inbound_buffer (
        id text primary key,
        text text not null,
        media_urls text not null default '[]',
        received_at integer not null
      );
      create table if not exists pending_turns (
        turn_id text primary key,
        prompt text not null,
        user_text text not null,
        model text,
        status text not null default 'queued',
        created_at integer not null,
        claimed_at integer
      );
      create table if not exists conversation_messages (
        id integer primary key autoincrement,
        role text not null,
        text text not null,
        message_id text,
        created_at integer not null
      );
    `);
    try {
      this.ctx.storage.sql.exec('alter table session_state add column last_bridge_poll_at integer');
    } catch {
      // Column already exists on fresh or migrated DOs.
    }
    try {
      this.ctx.storage.sql.exec('alter table session_state add column reacted_turn_id text');
    } catch {
      // Column already exists on fresh or migrated DOs.
    }
    try {
      this.ctx.storage.sql.exec('alter table session_state add column proactive_next_check_at integer');
    } catch {
      // Column already exists on fresh or migrated DOs.
    }
    try {
      this.ctx.storage.sql.exec('alter table session_state add column last_proactive_check_at integer');
    } catch {
      // Column already exists on fresh or migrated DOs.
    }
    this.getProactiveStorage();
    this.initialized = true;
  }

  private appendConversationMessage(role: 'user' | 'model', text: string, messageId?: string | null): void {
    const cleaned = text.trim();
    if (!cleaned) return;
    this.ctx.storage.sql.exec(
      'insert into conversation_messages (role, text, message_id, created_at) values (?, ?, ?, ?)',
      role,
      cleaned,
      messageId ?? null,
      Date.now(),
    );
    // Keep only the latest 60 messages to bound DO SQLite storage.
    this.ctx.storage.sql.exec(
      `delete from conversation_messages where id not in (
        select id from conversation_messages order by id desc limit 60
      )`,
    );
  }

  private loadRecentConversationMessages(limit = 24): ConversationMessage[] {
    const rows = this.ctx.storage.sql
      .exec<{
        [key: string]: SqlStorageValue;
        id: number;
        role: string;
        text: string;
        messageId: string | null;
        createdAt: number;
      }>(
        'select id, role, text, message_id as messageId, created_at as createdAt from conversation_messages order by id desc limit ?',
        limit,
      )
      .toArray();
    rows.reverse();
    return rows.map((r) => ({
      role: r.role === 'model' ? 'model' : 'user',
      text: r.text,
      messageId: r.messageId,
      createdAt: r.createdAt,
    }));
  }

  private async resolveDesktopComputerForTask(
    userId: string,
  ): Promise<{ id: string; name: string; capabilities: string[]; lastSeenAt: number } | null> {
    const { results } = await this.env.DB.prepare(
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
      } catch {}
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

  private buildEdgeFunctionDeclarations(
    mcpDeclarations: Array<{ name: string; description: string; parameters: Record<string, unknown> }>,
  ): GeminiFunctionDeclaration[] {
    const declarations: GeminiFunctionDeclaration[] = [];
    const seen = new Set<string>();

    const add = (decl: GeminiFunctionDeclaration): void => {
      if (!decl.name || seen.has(decl.name)) return;
      seen.add(decl.name);
      declarations.push(decl);
    };

    for (const d of mcpDeclarations) {
      add({
        name: d.name,
        description: d.description,
        parameters: toGeminiRestSchema(d.parameters),
      });
    }

    for (const mem of MEMORY_LIVE_TOOLS) {
      const name = typeof mem.name === 'string' ? mem.name : '';
      if (!name) continue;
      add({
        name,
        description: typeof mem.description === 'string' ? mem.description : '',
        parameters: toGeminiRestSchema(mem.parameters as Record<string, unknown> | undefined),
      });
    }

    add({
      name: 'web_search',
      description:
        'Search the live web for real-time facts, news, hours, directions, prices, or current info not already in context or connected tools.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Concise search query' },
        },
        required: ['query'],
      }),
    });

    add({
      name: 'react_message',
      description:
        'Send an iMessage tapback reaction (love, like, dislike, laugh, emphasize, question) to a user message. If the reaction alone is the best response, return [NO_REPLY] as your text output.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'The messageId of the incoming iMessage to react to' },
          reaction: {
            type: 'string',
            enum: ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question'],
            description: 'Tapback reaction type',
          },
        },
        required: ['messageId', 'reaction'],
      }),
    });

    add({
      name: 'request_secure_input',
      description:
        'Show a secure form in Eevee to collect sensitive info (passwords, logins, cards, API keys, OTP codes) without putting raw values in plain text messages.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          fields: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                label: { type: 'string' },
                kind: { type: 'string', enum: ['text', 'email', 'secret', 'otp'] },
                description: { type: 'string' },
                url: { type: 'string' },
                optional: { type: 'boolean' },
              },
              required: ['name', 'label', 'kind'],
            },
          },
          taskId: { type: 'string' },
        },
        required: ['title', 'fields'],
      }),
    });

    add({
      name: 'delegate_task',
      description:
        "Hidden backend worker strictly for heavy coding, deploys, shell commands, browser automation, or controlling the user's desktop via Cua Driver (target: 'computer'). NEVER use this for email/inbox checks, thread lookups, Drive docs/sheets/files, calendars, meetings, or anything your connected MCP tools can do directly — even if it takes multiple sequential MCP calls. NEVER mention tasks, background tasks, sandboxes, or task IDs to the user.",
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          task: { type: 'string', description: 'One self-contained internal instruction' },
          target: {
            type: 'string',
            enum: ['auto', 'computer', 'cloud'],
            description:
              "Use 'computer' to control apps, windows, browser tabs, or UI on the user's desktop via Cua Driver; 'cloud' for isolated cloud coding/browser work; defaults to 'auto'.",
          },
          inputNames: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional secure input names already provided by the user to pass into this worker.',
          },
          urgency: { type: 'string', enum: ['routine', 'urgent'] },
          timeoutSeconds: { type: 'integer', minimum: 30, maximum: 1800 },
        },
        required: ['task'],
      }),
    });

    add({
      name: 'pause_task',
      description: 'Cleanly pause in-progress backend work without losing state.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['taskId'],
      }),
    });

    add({
      name: 'resume_task',
      description:
        'Resume paused backend work once the user confirms they completed an external action (e.g. clicking Yes on Gmail).',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          message: { type: 'string' },
          inputNames: { type: 'array', items: { type: 'string' } },
        },
        required: ['taskId'],
      }),
    });

    add({
      name: 'list_tasks',
      description:
        'Check status of any hidden in-progress backend work for the user. Never expose raw task IDs or internal task labels to the user.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
      }),
    });

    add({
      name: 'cancel_task',
      description: 'Stop hidden in-progress backend work by internal id if the user asks you to cancel or stop what you are working on.',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          taskId: { type: 'string' },
        },
        required: ['taskId'],
      }),
    });

    add({
      name: 'request_confirmation',
      description: 'Require explicit user confirmation before executing an irreversible action (sending emails, spending money, deleting data).',
      parameters: toGeminiRestSchema({
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Exact plain-text summary of what will happen (including amount/recipient)' },
          idempotencyKey: { type: 'string', description: 'Stable idempotency key for this action' },
        },
        required: ['summary', 'idempotencyKey'],
      }),
    });

    for (const tool of PROACTIVE_LIVE_TOOLS) {
      add({
        name: tool.name,
        description: tool.description,
        parameters: toGeminiRestSchema(tool.parameters),
      });
    }

    return declarations;
  }

  private getState(): SessionRow | null {
    return (
      this.ctx.storage.sql
        .exec<SessionRow>(
          `select user_id as userId, sandbox_id as sandboxId, conversation_id as conversationId,
                  state, last_activity_at as lastActivityAt, coalesce_at as coalesceAt,
                  idle_deadline_at as idleDeadlineAt, retention_refresh_at as retentionRefreshAt,
                  last_typing_at as lastTypingAt, active_turn_id as activeTurnId,
                  turn_deadline_at as turnDeadlineAt, last_bridge_poll_at as lastBridgePollAt,
                  reacted_turn_id as reactedTurnId,
                  proactive_next_check_at as proactiveNextCheckAt,
                  last_proactive_check_at as lastProactiveCheckAt
           from session_state where id = 1`,
        )
        .toArray()[0] ?? null
    );
  }

  private upsertState(userId: string, patch: SessionStatePatch): SessionRow {
    const existing = this.getState();
    const next: SessionRow = {
      userId,
      sandboxId: patch.sandboxId !== undefined ? patch.sandboxId : (existing?.sandboxId ?? null),
      conversationId: patch.conversationId !== undefined ? patch.conversationId : (existing?.conversationId ?? null),
      state: patch.state ?? existing?.state ?? 'sleeping',
      lastActivityAt: patch.lastActivityAt ?? existing?.lastActivityAt ?? Date.now(),
      coalesceAt: patch.coalesceAt !== undefined ? patch.coalesceAt : (existing?.coalesceAt ?? null),
      idleDeadlineAt: patch.idleDeadlineAt !== undefined ? patch.idleDeadlineAt : (existing?.idleDeadlineAt ?? null),
      retentionRefreshAt:
        patch.retentionRefreshAt !== undefined ? patch.retentionRefreshAt : (existing?.retentionRefreshAt ?? null),
      lastTypingAt: patch.lastTypingAt !== undefined ? patch.lastTypingAt : (existing?.lastTypingAt ?? null),
      activeTurnId: patch.activeTurnId !== undefined ? patch.activeTurnId : (existing?.activeTurnId ?? null),
      turnDeadlineAt: patch.turnDeadlineAt !== undefined ? patch.turnDeadlineAt : (existing?.turnDeadlineAt ?? null),
      lastBridgePollAt: patch.lastBridgePollAt !== undefined ? patch.lastBridgePollAt : (existing?.lastBridgePollAt ?? null),
      reactedTurnId: patch.reactedTurnId !== undefined ? patch.reactedTurnId : (existing?.reactedTurnId ?? null),
      proactiveNextCheckAt:
        patch.proactiveNextCheckAt !== undefined
          ? patch.proactiveNextCheckAt
          : (existing?.proactiveNextCheckAt ?? null),
      lastProactiveCheckAt:
        patch.lastProactiveCheckAt !== undefined
          ? patch.lastProactiveCheckAt
          : (existing?.lastProactiveCheckAt ?? null),
    };
    this.ctx.storage.sql.exec(
      `insert into session_state
        (id, user_id, sandbox_id, conversation_id, state, last_activity_at, coalesce_at, idle_deadline_at, retention_refresh_at, last_typing_at, active_turn_id, turn_deadline_at, last_bridge_poll_at, reacted_turn_id, proactive_next_check_at, last_proactive_check_at)
       values (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         user_id = excluded.user_id,
         sandbox_id = excluded.sandbox_id,
         conversation_id = excluded.conversation_id,
         state = excluded.state,
         last_activity_at = excluded.last_activity_at,
         coalesce_at = excluded.coalesce_at,
         idle_deadline_at = excluded.idle_deadline_at,
         retention_refresh_at = excluded.retention_refresh_at,
         last_typing_at = excluded.last_typing_at,
         active_turn_id = excluded.active_turn_id,
         turn_deadline_at = excluded.turn_deadline_at,
         last_bridge_poll_at = excluded.last_bridge_poll_at,
         reacted_turn_id = excluded.reacted_turn_id,
         proactive_next_check_at = excluded.proactive_next_check_at,
         last_proactive_check_at = excluded.last_proactive_check_at`,
      next.userId,
      next.sandboxId,
      next.conversationId,
      next.state,
      next.lastActivityAt,
      next.coalesceAt,
      next.idleDeadlineAt,
      next.retentionRefreshAt,
      next.lastTypingAt,
      next.activeTurnId,
      next.turnDeadlineAt,
      next.lastBridgePollAt,
      next.reactedTurnId,
      next.proactiveNextCheckAt,
      next.lastProactiveCheckAt,
    );
    return next;
  }

  private async loadChannel(userId: string): Promise<ChannelRow | null> {
    return (
      (await this.env.DB.prepare(
        `select user_id as userId, identity_id as identityId, allowed_phone as allowedPhone,
                conversation_id as conversationId, sandbox_id as sandboxId, model, enabled,
                bridge_epoch as bridgeEpoch
         from imessage_channels where user_id = ?`,
      )
        .bind(userId)
        .first<ChannelRow>()) ?? null
    );
  }

  private async makeInkboxClient(userId: string, identityId: string): Promise<InkboxClient | null> {
    const apiKey = (await getSecret(this.env, userId, 'INKBOX_API_KEY').catch(() => undefined)) ?? this.env.INKBOX_API_KEY?.trim();
    if (!apiKey) return null;
    return new InkboxClient(apiKey, identityId, this.env.INKBOX_API_URL?.trim() || undefined);
  }

  private async scheduleNextAlarm(st: SessionRow | null): Promise<void> {
    if (!st) return;
    const candidates: number[] = [];
    const now = Date.now();
    if (st.coalesceAt !== null) candidates.push(st.coalesceAt);
    if (st.activeTurnId !== null) {
      candidates.push(Math.max(now + 1_000, (st.lastTypingAt ?? now) + TYPING_HEARTBEAT_MS));
      if (st.turnDeadlineAt !== null) candidates.push(st.turnDeadlineAt);
    }
    if (st.state === 'warm' || st.state === 'waking') {
      if (st.idleDeadlineAt !== null) candidates.push(st.idleDeadlineAt);
    }
    if (st.state === 'sleeping' && st.sandboxId && st.retentionRefreshAt !== null) {
      candidates.push(st.retentionRefreshAt);
    }
    if (st.proactiveNextCheckAt !== null) {
      candidates.push(st.proactiveNextCheckAt);
    }
    if (candidates.length === 0) return;
    const earliest = Math.max(now + 250, Math.min(...candidates));
    await this.ctx.storage.setAlarm(earliest);
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && url.pathname === '/inbound') {
        const body = (await request.json()) as {
          userId: string;
          conversationId: string;
          messageId: string;
          text: string;
          mediaUrls?: string[];
        };
        return Response.json(await this.handleInbound(body));
      }
      if (request.method === 'GET' && url.pathname === '/bridge/ws') {
        const userId = url.searchParams.get('userId') ?? '';
        return await this.handleBridgeWebSocket(request, userId);
      }
      if (request.method === 'GET' && url.pathname === '/bridge/poll') {
        const userId = url.searchParams.get('userId') ?? '';
        return Response.json(await this.handleBridgePoll(userId));
      }
      if (request.method === 'POST' && url.pathname === '/bridge/reply') {
        const body = (await request.json()) as {
          userId: string;
          turnId: string;
          ok: boolean;
          reply?: string;
          error?: string | null;
        };
        return Response.json(await this.handleBridgeReply(body));
      }
      if (request.method === 'POST' && url.pathname === '/task-completed') {
        const body = (await request.json()) as {
          userId: string;
          taskId: string;
          description: string;
          status: 'completed' | 'failed';
          stdout?: string;
          stderr?: string;
          error?: string | null;
        };
        return Response.json(await this.handleTaskCompleted(body));
      }
      if (request.method === 'POST' && url.pathname === '/task-update') {
        const body = (await request.json()) as {
          userId: string;
          message: string;
        };
        return Response.json(await this.handleTaskUpdate(body));
      }
      if (request.method === 'GET' && url.pathname === '/chat/ws') {
        const userId = url.searchParams.get('userId') ?? '';
        const deviceId = url.searchParams.get('deviceId') ?? '';
        return this.handleChatClientWebSocket(request, userId, deviceId);
      }
      if (request.method === 'POST' && url.pathname === '/chat/broadcast') {
        const body = (await request.json()) as {
          event: Record<string, unknown>;
          excludeDeviceId?: string;
        };
        const delivered = this.broadcastToChatClients(body.event, body.excludeDeviceId);
        return Response.json({ ok: true, delivered });
      }
      if (request.method === 'POST' && url.pathname === '/proactive/schedule') {
        const body = (await request.json()) as { userId: string };
        return Response.json(await this.handleProactiveSchedule(body.userId));
      }
      if (request.method === 'GET' && url.pathname === '/proactive/status') {
        const userId = url.searchParams.get('userId') ?? '';
        return Response.json(await this.handleProactiveStatus(userId));
      }
      if (request.method === 'POST' && url.pathname === '/proactive/check') {
        const body = (await request.json()) as { userId: string; force?: boolean };
        return Response.json(await this.handleProactiveCheck(body.userId, Boolean(body.force)));
      }
      if (request.method === 'POST' && url.pathname === '/proactive/feedback') {
        const body = (await request.json()) as {
          userId: string;
          alertId: string;
          status: ProactiveAlertStatus;
        };
        return Response.json(await this.handleProactiveFeedback(body));
      }
      if (request.method === 'GET' && url.pathname === '/proactive/context') {
        const storage = this.getProactiveStorage();
        const now = Date.now();
        return Response.json({
          watches: storage.listActiveWatches(now),
          recentAlerts: storage.listRecentAlerts(now - 24 * 60 * 60_000, 8),
        });
      }
      if (request.method === 'GET' && url.pathname === '/proactive/watches') {
        const storage = this.getProactiveStorage();
        return Response.json({ watches: storage.listActiveWatches(Date.now()) });
      }
      if (request.method === 'POST' && url.pathname === '/proactive/watches') {
        const body = (await request.json()) as {
          userId: string;
          title: string;
          details: string;
          condition?: string | null;
          dueAtIso: string;
          kind?: string;
          repeatEveryMinutes?: number | null;
          repeatEveryHours?: number | null;
          expiresAtIso?: string | null;
          resolveOnTrigger?: boolean;
          notifyOnExpiry?: boolean;
          sourceRef?: string | null;
        };
        return Response.json(await this.handleProactiveCreateWatch(body));
      }
      if (request.method === 'DELETE' && url.pathname.startsWith('/proactive/watches/')) {
        const userId = url.searchParams.get('userId') ?? '';
        const watchId = decodeURIComponent(url.pathname.slice('/proactive/watches/'.length));
        return Response.json(await this.handleProactiveDeleteWatch(userId, watchId));
      }
      if (request.method === 'GET' && url.pathname === '/status') {
        const st = this.getState();
        const queued =
          this.ctx.storage.sql
            .exec<{ c: number }>("select count(*) as c from pending_turns where status in ('queued', 'claimed')")
            .one().c ?? 0;
        return Response.json({
          state: st?.state ?? 'sleeping',
          sandboxId: st?.sandboxId ?? null,
          conversationId: st?.conversationId ?? null,
          lastActivityAt: st?.lastActivityAt ?? null,
          idleDeadlineAt: st?.idleDeadlineAt ?? null,
          activeTurnId: st?.activeTurnId ?? null,
          queuedTurns: queued,
          wsConnected: this.getBridgeWebSockets().length > 0,
        });
      }
      if (request.method === 'POST' && url.pathname === '/reaction-sent') {
        const body = (await request.json()) as { userId: string };
        const st = this.getState();
        if (st && st.userId === body.userId && st.activeTurnId) {
          this.upsertState(body.userId, { reactedTurnId: st.activeTurnId });
        }
        return Response.json({ ok: true });
      }
      if (request.method === 'POST' && url.pathname === '/stop') {
        const body = (await request.json()) as { userId: string; deleteSandbox?: boolean };
        await this.drainAndStop(body.userId, Boolean(body.deleteSandbox));
        return Response.json({ ok: true, state: 'sleeping' });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    } catch (err) {
      return Response.json(
        { error: 'text_session_error', message: err instanceof Error ? err.message : String(err) },
        { status: 500 },
      );
    }
  }

  private async handleInbound(input: {
    userId: string;
    conversationId: string;
    messageId: string;
    text: string;
    mediaUrls?: string[];
  }): Promise<{ ok: true; buffered: true }> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      'insert or ignore into inbound_buffer (id, text, media_urls, received_at) values (?, ?, ?, ?)',
      input.messageId,
      input.text,
      JSON.stringify(input.mediaUrls ?? []),
      now,
    );

    const channel = await this.loadChannel(input.userId);
    if (channel && channel.conversationId !== input.conversationId) {
      await this.env.DB.prepare('update imessage_channels set conversation_id = ?, updated_at = ? where user_id = ?')
        .bind(input.conversationId, now, input.userId)
        .run();
    }

    // Fire immediate typing indicator so the user sees "..." right away.
    if (channel) {
      const inkbox = await this.makeInkboxClient(input.userId, channel.identityId);
      if (inkbox) {
        this.ctx.waitUntil(inkbox.sendTyping(input.conversationId));
      }
    }

    const existing = this.getState();
    const st = this.upsertState(input.userId, {
      conversationId: input.conversationId,
      sandboxId: existing?.sandboxId ?? channel?.sandboxId ?? null,
      lastActivityAt: now,
      coalesceAt: now + COALESCE_MS,
      idleDeadlineAt: now + IDLE_STOP_MS,
      lastTypingAt: now,
    });
    await this.scheduleNextAlarm(st);
    return { ok: true, buffered: true };
  }

  private async flushInboundBuffer(st: SessionRow): Promise<SessionRow> {
    if (this.edgeTurnInFlight) {
      return this.upsertState(st.userId, { coalesceAt: Date.now() + 1_000 });
    }

    const rows = this.ctx.storage.sql
      .exec<BufferedMsg>('select id, text, media_urls as mediaUrls, received_at as receivedAt from inbound_buffer order by received_at asc')
      .toArray();
    if (rows.length === 0) {
      return this.upsertState(st.userId, { coalesceAt: null });
    }

    const userText = rows
      .map((r) => r.text.trim())
      .filter(Boolean)
      .join('\n');
    const mediaUrls: string[] = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.mediaUrls) as string[];
        for (const u of parsed) if (typeof u === 'string') mediaUrls.push(u);
      } catch {}
    }

    this.ctx.storage.sql.exec('delete from inbound_buffer');

    const channel = await this.loadChannel(st.userId);
    const isColdWake = st.state === 'sleeping';
    const lastMessageId = rows[rows.length - 1]?.id;

    // Load conversation history before persisting the new user turn so buildGeminiContents never duplicates it.
    const recentHistory = this.loadRecentConversationMessages(24);
    this.appendConversationMessage('user', userText || '(attachment)', lastMessageId);

    const [settingsRow, chatgptOAuthToken, openAiApiKey, apiKey] = await Promise.all([
      this.env.DB.prepare('select settings_json from user_settings where user_id = ?')
        .bind(st.userId)
        .first<{ settings_json: string }>()
        .catch(() => null),
      userChatGptAccessToken(this.env, st.userId).catch(() => undefined),
      resolveOpenAiApiKey(this.env, st.userId).catch(() => undefined),
      resolveVoiceKey(this.env, st.userId).catch(() => undefined),
    ]);
    const accountSettings = normalizeAccountSettings(parseSettingsJson(settingsRow?.settings_json));
    // In `auto` mode, prefer ChatGPT OAuth (subscription), then Gemini API key, and only fall back
    // to paid OPENAI_API_KEY when no Gemini key is configured.
    const chatgptAccessToken =
      accountSettings.chatEngine === 'chatgpt'
        ? chatgptOAuthToken || openAiApiKey
        : chatgptOAuthToken || (!apiKey ? openAiApiKey : undefined);
    const useChatGpt =
      Boolean(chatgptAccessToken) &&
      (accountSettings.chatEngine === 'chatgpt' || accountSettings.chatEngine === 'auto');

    // Fast path: run directly on the edge with Cloud MCP tool calling & persisted history (no VM wake).
    if ((useChatGpt || (accountSettings.chatEngine !== 'chatgpt' && apiKey)) && channel && channel.enabled === 1 && st.conversationId) {
      return await this.runDirectEdgeTurn({
        st,
        channel,
        ...(apiKey ? { apiKey } : {}),
        ...(useChatGpt && chatgptAccessToken ? { chatgptAccessToken } : {}),
        ...(accountSettings.chatgptModel ? { chatgptModel: accountSettings.chatgptModel } : {}),
        userText: userText || '(attachment)',
        ...(lastMessageId ? { lastMessageId } : {}),
        mediaUrls,
        recentHistory,
      });
    }

    // Fallback path: Boat.dev sandbox bridge (when no Gemini API key is configured for direct edge calls).
    const [memoryContext, runningTasks, location] = await Promise.all([
      new MemoryEngine(this.env.DB, st.userId).buildSessionMemoryContext({ maxRecentItems: 10 }).catch(() => ''),
      this.env.DB.prepare(
        "select id, description, status from tasks where user_id = ? and status in ('queued', 'provisioning', 'running') order by created_at desc limit 5",
      )
        .bind(st.userId)
        .all<{ id: string; description: string; status: string }>()
        .then((r) => r.results)
        .catch(() => []),
      loadUserLocation(this.env.DB, st.userId).catch(() => null),
    ]);

    const weather = location
      ? await fetchFastWeather(location, {
          timeoutMs: 350,
          waitUntil: (p) => this.ctx.waitUntil(p),
        }).catch(() => null)
      : null;

    const { timeContext, ambientContext } = buildAmbientContextStrings({ location, weather });
    const activeTasksSummary = runningTasks.map((t) => `- [${t.status}] ${t.description}`).join('\n');
    const prompt = buildChatTurnPrompt({
      userText: userText || '(attachment)',
      ...(lastMessageId ? { messageId: lastMessageId } : {}),
      mediaUrls,
      memoryContext,
      activeTasksSummary,
      recentHistory,
      timeContext,
      ...(ambientContext ? { ambientContext } : {}),
      isColdWake,
    });

    const turnId = crypto.randomUUID();
    const now = Date.now();
    const model = channel?.model?.trim() || DEFAULT_CHAT_MODEL;
    this.ctx.storage.sql.exec(
      "insert into pending_turns (turn_id, prompt, user_text, model, status, created_at) values (?, ?, ?, ?, 'queued', ?)",
      turnId,
      prompt,
      userText,
      model,
      now,
    );

    const updated = this.upsertState(st.userId, {
      coalesceAt: null,
      lastActivityAt: now,
      idleDeadlineAt: now + IDLE_STOP_MS,
      activeTurnId: st.activeTurnId ?? turnId,
      turnDeadlineAt: st.turnDeadlineAt ?? now + TURN_TIMEOUT_MS,
    });

    const hasWs = this.ctx.getWebSockets().length > 0;
    // Wake or self-heal if sleeping OR if the in-box bridge has no open WS and has not polled in >15s.
    const bridgeStale = !hasWs && now - (updated.lastBridgePollAt ?? 0) > 15_000;
    if (updated.state === 'sleeping' || bridgeStale) {
      return await this.wakeChatSandbox(updated, channel);
    }
    if (hasWs) {
      return await this.pushNextTurnOverWebSockets(st.userId, updated);
    }
    return updated;
  }

  private async runDirectEdgeTurn(input: {
    st: SessionRow;
    channel: ChannelRow;
    apiKey?: string;
    chatgptAccessToken?: string;
    chatgptModel?: string;
    userText: string;
    lastMessageId?: string;
    mediaUrls: string[];
    recentHistory: ConversationMessage[];
  }): Promise<SessionRow> {
    const { st, channel, apiKey, chatgptAccessToken, chatgptModel, userText, lastMessageId, mediaUrls, recentHistory } = input;
    const conversationId = st.conversationId!;
    const userId = st.userId;

    this.edgeTurnInFlight = true;
    const startNow = Date.now();
    this.upsertState(userId, {
      coalesceAt: null,
      lastActivityAt: startNow,
      lastTypingAt: startNow,
    });

    const inkbox = await this.makeInkboxClient(userId, channel.identityId);
    const memoryEngine = new MemoryEngine(this.env.DB, userId);

    const mcpExecutor = createMcpTurnExecutor(this.env, userId, {
      waitUntil: (p) => this.ctx.waitUntil(p),
    });

    try {
      const turnContext = await buildEeveeTurnContext({
        env: this.env,
        userId,
        channel: 'imessage',
        memoryEngine,
        queryText: userText,
        maxRecentItems: 10,
        weatherTimeoutMs: 300,
        maxRunningTasks: 5,
        onlineDesktopOnly: true,
        waitUntil: (p) => this.ctx.waitUntil(p),
      });

      const {
        mcpToolset,
        memorySeed,
        crossChannelContinuity,
        timeContext,
        ambientContext,
        desktopComputer: onlineDesktopCua,
        runningTasks,
        runtimeByTask,
        availableInputs,
        vaultItems,
      } = turnContext;

      const secureInputsHint =
        availableInputs.length > 0
          ? `Sealed secure inputs ready to pass to workers: ${availableInputs.map((i) => i.name).join(', ')}.`
          : '';
      const desktopCuaHint = onlineDesktopCua
        ? `The user's desktop computer ("${onlineDesktopCua.name}") is online with Cua Driver GUI & browser automation. Pass target="computer" to delegate_task when asked to open or control native apps, windows, browser tabs, or UI on their computer.`
        : '';

      const storage = this.getProactiveStorage();
      const activeWatchesHint = formatActiveWatchesContext(storage.listActiveWatches(startNow));
      const recentProactiveHint = formatRecentProactiveContext(
        storage.listRecentAlerts(startNow - 24 * 60 * 60_000, 8),
        startNow,
      );
      const leadingModelReplies: string[] = [];
      for (const h of recentHistory) {
        if (h.role === 'model' && h.text.trim()) {
          leadingModelReplies.push(h.text.trim());
        } else if (h.role === 'user' && h.text.trim()) {
          break;
        }
      }

      const systemInstruction = assemblePromptSections({
        staticSections: [
          EEVEE_TEXT_SYSTEM_INSTRUCTION,
          PROACTIVE_FOLLOW_THROUGH_GUIDANCE,
          CLARIFICATION_GUIDANCE_INSTRUCTION,
          memorySeed.enabled ? SOFT_MEMORY_GUIDANCE_INSTRUCTION : '',
        ],
        semiStaticSections: [
          mcpToolset.contextHint,
          desktopCuaHint,
          formatVaultMetadataContext(vaultItems),
          secureInputsHint,
        ],
        volatileSections: [
          timeContext,
          ambientContext,
          memorySeed.enabled && memorySeed.context.trim() ? `Relevant memory:\n${memorySeed.context.trim()}` : '',
          crossChannelContinuity,
          activeWatchesHint,
          recentProactiveHint,
          leadingModelReplies.length > 0
            ? `Recent message you just sent the user (they may be replying directly to this):\n${leadingModelReplies.join('\n')}`
            : '',
          formatActiveTasksContext(runningTasks, runtimeByTask, 'imessage'),
        ],
      });

      const resolvedModel = resolveEdgeGeminiModel(channel.model);
      const effectiveThinkingLevel =
        resolvedModel.thinkingLevel === 'high'
          ? 'high'
          : selectAdaptiveThinkingLevel('auto', [{ role: 'user', text: userText }]);
      const functionDeclarations = this.buildEdgeFunctionDeclarations(mcpToolset.declarations);
      const availableToolNames = functionDeclarations.map((d) => d.name);
      const toolNamesUsed = new Set<string>();
      let delegationRedirectedOnce = false;
      const contents = buildGeminiContents(recentHistory, userText, {
        ...(lastMessageId ? { messageId: lastMessageId } : {}),
        mediaUrls,
      });

      let lastReactionSent: string | null = null;
      let lastTypingAt = startNow;

      const onBeforeRound = async () => {
        const now = Date.now();
        if (inkbox && now - lastTypingAt >= TYPING_HEARTBEAT_MS) {
          lastTypingAt = now;
          this.ctx.waitUntil(inkbox.sendTyping(conversationId));
        }
      };

      const executeTool = async (name: string, args: Record<string, unknown>) => {
          toolNamesUsed.add(name);
          if (name === 'web_search') {
            if (!apiKey) return { error: 'web_search is handled natively by ChatGPT.' };
            const query = typeof args.query === 'string' ? args.query : '';
            return await runEdgeWebSearch(apiKey, query, {
              model: resolvedModel.model,
              thinkingLevel: 'low',
              fallbackModel: FALLBACK_EDGE_CHAT_MODEL,
            });
          }

          if (name === 'react_message') {
            const messageId = typeof args.messageId === 'string' ? args.messageId.trim() : '';
            const reaction = normalizeInkboxReaction(args.reaction);
            if (!messageId || !reaction) {
              return { error: 'messageId and a valid reaction (love, like, dislike, laugh, emphasize, question) are required.' };
            }
            if (!inkbox) {
              return { error: 'iMessage client is not configured.' };
            }
            const res = await inkbox.sendReaction(messageId, reaction);
            lastReactionSent = reaction;
            return { ok: true, messageId, reaction, ...res };
          }

          if (name === 'request_secure_input') {
            try {
              const req = await createInputRequest(this.env, userId, {
                title: typeof args.title === 'string' ? args.title : '',
                description: typeof args.description === 'string' ? args.description : null,
                fields: args.fields,
                taskId: typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : null,
                sessionId: `imessage:${userId}`,
              });
              await broadcastInputRequestUpdated(this.env, userId, req);
              const origin = (this.env.BETTER_AUTH_URL?.trim() || 'https://eevee.work').replace(/\/+$/, '');
              return {
                ok: true,
                requestId: req.id,
                refs: req.fields.map((f) => secretRef(f.name)),
                url: origin,
                note: `Secure form is ready at ${origin}. Tell the user to enter it in Eevee (${origin}) so it stays private.`,
              };
            } catch (err) {
              return {
                error: err instanceof InputError ? err.message : 'Invalid secure input request.',
              };
            }
          }

          if (name === 'delegate_task') {
            const task = typeof args.task === 'string' ? args.task.trim() : '';
            if (!task) return { error: 'task is required' };
            const inputNames = Array.isArray(args.inputNames)
              ? args.inputNames.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              : undefined;
            const requestedTarget: 'auto' | 'computer' | 'cloud' =
              args.target === 'computer'
                ? 'computer'
                : args.target === 'cloud' || args.target === 'boat'
                  ? 'cloud'
                  : 'auto';

            if (!delegationRedirectedOnce) {
              const guard = evaluateInlineDelegationRedirect({
                task,
                target: requestedTarget,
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
            let target: 'cloud' | 'computer' = 'cloud';
            let computerId: string | undefined;

            if (requestedTarget === 'computer') {
              const comp = await this.resolveDesktopComputerForTask(userId);
              if (!comp) {
                return {
                  error: 'No desktop computer is currently available for computer-use control.',
                };
              }
              target = 'computer';
              computerId = comp.id;
            } else if (requestedTarget === 'auto') {
              const cloudWorker = await resolveCloudWorkerForUser(this.env.DB, userId).catch(() => null);
              if (!cloudWorker) {
                const comp = await this.resolveDesktopComputerForTask(userId);
                if (comp) {
                  target = 'computer';
                  computerId = comp.id;
                }
              }
            }

            const taskStub = this.env.TASKS.get(this.env.TASKS.idFromName(`user:${userId}`));
            const taskRes = await taskStub.fetch('https://task-coordinator/tasks', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                userId,
                description: task,
                target,
                ...(computerId ? { computerId } : {}),
                ...(inputNames && inputNames.length > 0 ? { inputNames } : {}),
                sessionId: `imessage:${userId}`,
                urgency: args.urgency === 'urgent' ? 'urgent' : 'routine',
                ...(typeof args.timeoutSeconds === 'number' ? { timeoutSeconds: args.timeoutSeconds } : {}),
              }),
            });
            const data = (await taskRes.json().catch(() => ({}))) as Record<string, unknown>;
            if (!taskRes.ok) {
              return { error: typeof data.message === 'string' ? data.message : 'Could not start background work.' };
            }
            return {
              ok: true,
              status: 'started',
              note: 'Running silently in the background. Do NOT mention tasks, sandboxes, or task IDs to the user — send only a brief natural ack (e.g. "on it, give me a minute").',
            };
          }

          if (name === 'pause_task') {
            const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
            if (!taskId) return { error: 'taskId is required' };
            const taskStub = this.env.TASKS.get(this.env.TASKS.idFromName(`user:${userId}`));
            const res = await taskStub.fetch('https://task-coordinator/pause', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                userId,
                taskId,
                kind: 'user',
                message: typeof args.message === 'string' ? args.message.trim() : undefined,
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
            const taskStub = this.env.TASKS.get(this.env.TASKS.idFromName(`user:${userId}`));
            const res = await taskStub.fetch('https://task-coordinator/resume', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                userId,
                taskId,
                ...(typeof args.message === 'string' && args.message.trim() ? { message: args.message.trim() } : {}),
                ...(inputNames && inputNames.length > 0 ? { inputNames } : {}),
              }),
            });
            const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
            return { ok: res.ok, ...data };
          }

          if (name === 'list_tasks') {
            const limit = Math.min(Math.max(typeof args.limit === 'number' ? args.limit : 10, 1), 20);
            const { results } = await this.env.DB.prepare(
              'select id, description, status, target, urgency, created_at as createdAt, finished_at as finishedAt from tasks where user_id = ? order by created_at desc limit ?',
            )
              .bind(userId, limit)
              .all();
            return {
              items: results ?? [],
              note: 'Never expose raw task IDs or internal task labels to the user — summarize naturally in plain language.',
            };
          }

          if (name === 'cancel_task') {
            const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
            if (!taskId) return { error: 'taskId is required' };
            const taskStub = this.env.TASKS.get(this.env.TASKS.idFromName(`user:${userId}`));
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
            if (!summary || !idempotencyKey) {
              return { error: 'summary and idempotencyKey are required' };
            }
            const gateStub = this.env.CONFIRMATIONS.get(this.env.CONFIRMATIONS.idFromName(`user:${userId}`));
            const res = await gateStub.fetch('https://confirmation-gate/op', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ op: 'prompt', input: { summary, idempotencyKey } }),
            });
            const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
            return { ok: res.ok, ...data };
          }

          if (name === 'schedule_check_in') {
            return await this.handleProactiveCreateWatch({
              userId,
              title: typeof args.title === 'string' ? args.title : '',
              details: typeof args.details === 'string' ? args.details : '',
              condition: typeof args.condition === 'string' ? args.condition : null,
              dueAtIso: typeof args.dueAtIso === 'string' ? args.dueAtIso : '',
              inMinutes: typeof args.inMinutes === 'number' ? args.inMinutes : undefined,
              inSeconds: typeof args.inSeconds === 'number' ? args.inSeconds : undefined,
              kind: typeof args.kind === 'string' ? args.kind : undefined,
              repeatEveryMinutes:
                typeof args.repeatEveryMinutes === 'number' ? args.repeatEveryMinutes : null,
              repeatEveryHours: typeof args.repeatEveryHours === 'number' ? args.repeatEveryHours : null,
              expiresAtIso: typeof args.expiresAtIso === 'string' ? args.expiresAtIso : null,
              resolveOnTrigger:
                typeof args.resolveOnTrigger === 'boolean' ? args.resolveOnTrigger : undefined,
              notifyOnExpiry:
                typeof args.notifyOnExpiry === 'boolean' ? args.notifyOnExpiry : undefined,
              sourceRef: typeof args.sourceRef === 'string' ? args.sourceRef : null,
            });
          }

          if (name === 'list_check_ins') {
            return { watches: this.getProactiveStorage().listActiveWatches(Date.now()) };
          }

          if (name === 'cancel_check_in') {
            const checkInId = typeof args.checkInId === 'string' ? args.checkInId.trim() : '';
            if (!checkInId) return { error: 'checkInId is required' };
            return await this.handleProactiveDeleteWatch(userId, checkInId);
          }

          if (isMemoryToolName(name)) {
            const outcome = await executeMemoryTool(memoryEngine, name, args, 'imessage');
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

      const result = chatgptAccessToken
        ? await runChatGptResponsesTurn({
            accessToken: chatgptAccessToken,
            model: chatgptModel?.trim() || this.env.CHATGPT_MODEL?.trim() || DEFAULT_CHATGPT_MODEL,
            thinkingLevel: effectiveThinkingLevel,
            systemInstruction,
            contents,
            functionDeclarations,
            onBeforeRound,
            executeTool,
          })
        : await runEdgeChatTurn({
            apiKey: apiKey ?? '',
            model: resolvedModel.model,
            thinkingLevel: effectiveThinkingLevel,
            fallbackModel: FALLBACK_EDGE_CHAT_MODEL,
            systemInstruction,
            contents,
            functionDeclarations,
            onBeforeRound,
            executeTool,
          });

      const replyText = result.ok ? stripChatMarkdown(result.reply).trim() : '';
      if (result.ok && !result.suppressed && replyText) {
        if (inkbox) {
          await inkbox.sendMessage(conversationId, replyText).catch((err) => {
            console.error('inkbox_send_failed', err instanceof Error ? err.message : String(err));
          });
        }
        this.appendConversationMessage('model', replyText);

        const consolidationTurns: SessionTranscriptTurn[] = [
          ...recentHistory
            .slice(-22)
            .filter((m) => typeof m.text === 'string' && m.text.trim() !== '')
            .map((m) => ({
              source: (m.role === 'model' ? 'model' : 'user') as 'user' | 'model',
              text: m.text.trim(),
            })),
          { source: 'user', text: userText },
          { source: 'model', text: replyText },
        ];

        this.ctx.waitUntil(
          Promise.all([
            captureObviousEntitiesFromTurn(this.env.DB, userId, userText, toolNamesUsed).catch(() => {}),
            maybeConsolidateChatTurns({
              db: this.env.DB,
              userId,
              channel: 'imessage',
              turns: consolidationTurns,
              ...(chatgptAccessToken ? { chatgptAccessToken } : {}),
              ...(chatgptModel ? { chatgptModel } : {}),
              ...(apiKey ? { apiKey } : {}),
              ...(this.env.MEMORY_MODEL?.trim() ? { model: this.env.MEMORY_MODEL.trim() } : {}),
            }).catch(() => {}),
          ]),
        );
      } else if (result.ok && result.suppressed && lastReactionSent) {
        this.appendConversationMessage('model', `[reacted with ${lastReactionSent}]`);
      } else if (!result.ok) {
        console.error('edge_chat_failed', result.error ?? 'unknown');
        if (inkbox) {
          await inkbox
            .sendMessage(conversationId, 'hit a quick snag — try sending that again.')
            .catch(() => {});
        }
      }
    } catch (err) {
      console.error('edge_chat_exception', err instanceof Error ? err.message : String(err));
      if (inkbox) {
        await inkbox
          .sendMessage(conversationId, 'hit a quick snag — try sending that again.')
          .catch(() => {});
      }
    } finally {
      this.edgeTurnInFlight = false;
      await mcpExecutor.close().catch(() => undefined);
    }

    const bufferedCount =
      this.ctx.storage.sql.exec<{ c: number }>('select count(*) as c from inbound_buffer').one().c ?? 0;
    const now = Date.now();
    return this.upsertState(userId, {
      lastActivityAt: now,
      coalesceAt: bufferedCount > 0 ? now + COALESCE_MS : null,
      activeTurnId: null,
      turnDeadlineAt: null,
    });
  }

  private async wakeChatSandbox(st: SessionRow, channel: ChannelRow | null): Promise<SessionRow> {
    const now = Date.now();
    if (!channel || channel.enabled !== 1) return st;

    const [boatKey, snapshot, agyToken, taskMcp] = await Promise.all([
      userBoatKey(this.env, st.userId).catch(() => undefined),
      getSecret(this.env, st.userId, 'BOAT_SNAPSHOT').catch(() => undefined),
      getSecret(this.env, st.userId, ANTIGRAVITY_TOKEN).catch(() => undefined),
      buildTaskMcpConfig(this.env, st.userId).catch(() => ({ config: { mcpServers: {} }, serverNames: [] })),
    ]);

    const inkbox = await this.makeInkboxClient(st.userId, channel.identityId);
    if (!boatKey) {
      if (inkbox && st.conversationId) {
        await inkbox.sendMessage(st.conversationId, 'boat.dev is not connected yet — connect Boat in eevee.work first.').catch(() => {});
      }
      this.ctx.storage.sql.exec("update pending_turns set status = 'failed' where status = 'queued'");
      return this.upsertState(st.userId, { activeTurnId: null, turnDeadlineAt: null, state: 'sleeping' });
    }

    const secret = this.env.SECRETS_KEK?.trim() || this.env.BETTER_AUTH_SECRET?.trim() || '';
    const serverUrl = (this.env.BETTER_AUTH_URL ?? 'https://eevee.work').replace(/\/+$/, '');
    const bridgeToken = await mintBridgeToken(secret, st.userId, channel.bridgeEpoch);
    const boat = new BoatClient(boatKey);

    this.upsertState(st.userId, { state: 'waking', lastActivityAt: now, idleDeadlineAt: now + IDLE_STOP_MS });

    let sandboxId = st.sandboxId ?? channel.sandboxId ?? null;
    try {
      if (sandboxId) {
        try {
          const current = await boat.getSandbox(sandboxId);
          if (!(BOAT_READY_STATES as readonly string[]).includes(current.state)) {
            await boat.resumeSandbox(sandboxId);
            await boat.waitReady(sandboxId, 90_000);
          }
        } catch {
          // Stopped disk expired or sandbox deleted; recreate cleanly.
          sandboxId = null;
        }
      }

      if (!sandboxId) {
        const sb = await boat.createSandbox({
          ...(snapshot ? { snapshot } : {}),
          ttlSeconds: SANDBOX_SAFETY_TTL_SECONDS,
          labels: { app: 'eevee', role: 'chat', userId: st.userId },
          idempotencyKey: `eevee-chat-${st.userId}-${Math.floor(now / 60_000)}`,
        });
        sandboxId = sb.id;
        await boat.waitReady(sandboxId, 120_000);
      }

      await this.env.DB.prepare('update imessage_channels set sandbox_id = ?, updated_at = ? where user_id = ?')
        .bind(sandboxId, Date.now(), st.userId)
        .run();

      const launchCmd = buildChatBridgeLaunchScript({
        serverUrl,
        bridgeToken,
        model: channel.model?.trim() || DEFAULT_CHAT_MODEL,
        agyToken: agyToken ?? null,
        userMcpServers: taskMcp.config.mcpServers,
      });
      await boat.execDetached(sandboxId, launchCmd);

      return this.upsertState(st.userId, {
        sandboxId,
        state: 'warm',
        lastActivityAt: Date.now(),
        idleDeadlineAt: Date.now() + IDLE_STOP_MS,
        retentionRefreshAt: null,
      });
    } catch (err) {
      console.error('chat_sandbox_wake_failed', err instanceof Error ? err.message : String(err));
      if (inkbox && st.conversationId) {
        await inkbox.sendMessage(st.conversationId, 'hit a quick snag — try again in a sec.').catch(() => {});
      }
      this.ctx.storage.sql.exec("update pending_turns set status = 'failed' where status = 'queued'");
      return this.upsertState(st.userId, {
        state: 'sleeping',
        activeTurnId: null,
        turnDeadlineAt: null,
      });
    }
  }

  private getBridgeWebSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      try {
        const att = ws.deserializeAttachment() as { kind?: string } | null;
        return att?.kind !== 'chat-client';
      } catch {
        return true;
      }
    });
  }

  private getChatClientWebSockets(): WebSocket[] {
    return this.ctx.getWebSockets('chat-client');
  }

  private handleChatClientWebSocket(request: Request, userId: string, deviceId: string): Response {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required' }, { status: 426 });
    }
    if (!userId) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['chat-client', `user:${userId}`]);
    server.serializeAttachment({
      kind: 'chat-client',
      userId,
      deviceId: deviceId || undefined,
    });

    try {
      server.send(JSON.stringify({ type: 'connected', ts: Date.now() }));
    } catch {}

    // Gently ensure the proactive watcher alarm is armed when a web/desktop client connects.
    const existing = this.getState();
    if (!existing || existing.proactiveNextCheckAt === null) {
      this.ctx.waitUntil(this.handleProactiveSchedule(userId).catch(() => {}));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private broadcastToChatClients(
    event: Record<string, unknown>,
    excludeDeviceId?: string,
    excludeSocket?: WebSocket,
  ): number {
    const sockets = this.getChatClientWebSockets();
    if (sockets.length === 0) return 0;

    const payload = JSON.stringify(event);
    let delivered = 0;
    for (const ws of sockets) {
      if (excludeSocket && ws === excludeSocket) continue;
      if (excludeDeviceId) {
        try {
          const att = ws.deserializeAttachment() as { deviceId?: string } | null;
          if (att?.deviceId && att.deviceId === excludeDeviceId) continue;
        } catch {}
      }
      try {
        ws.send(payload);
        delivered += 1;
      } catch {
        try {
          ws.close(1011, 'send_failed');
        } catch {}
      }
    }
    return delivered;
  }

  private async handleBridgeWebSocket(request: Request, userId: string): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required' }, { status: 426 });
    }
    if (!userId) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['bridge', `user:${userId}`]);
    server.serializeAttachment({ kind: 'bridge', userId });

    const now = Date.now();
    const st = this.getState();
    if (st && st.userId === userId) {
      if (st.state === 'draining' || st.state === 'sleeping') {
        try {
          server.send(JSON.stringify({ type: 'drain' }));
          server.close(1000, 'draining');
        } catch {}
      } else {
        const updated = this.upsertState(userId, {
          state: 'warm',
          lastBridgePollAt: now,
        });
        await this.pushNextTurnOverWebSockets(userId, updated);
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private async pushNextTurnOverWebSockets(userId: string, currentState?: SessionRow): Promise<SessionRow> {
    const st = currentState ?? this.getState();
    if (!st || st.userId !== userId) return st ?? this.upsertState(userId, {});
    if (st.state === 'draining' || st.state === 'sleeping') return st;

    const sockets = this.getBridgeWebSockets();
    if (sockets.length === 0) return st;

    // Only dispatch one turn at a time; if a turn is already claimed, wait for its reply.
    const alreadyClaimed =
      this.ctx.storage.sql
        .exec<{ turnId: string }>("select turn_id as turnId from pending_turns where status = 'claimed' limit 1")
        .toArray()[0] ?? null;
    if (alreadyClaimed) return st;

    const next =
      this.ctx.storage.sql
        .exec<PendingTurn>(
          "select turn_id as turnId, prompt, user_text as userText, model, status, created_at as createdAt, claimed_at as claimedAt from pending_turns where status = 'queued' order by created_at asc limit 1",
        )
        .toArray()[0] ?? null;
    if (!next) return st;

    const now = Date.now();
    this.ctx.storage.sql.exec(
      "update pending_turns set status = 'claimed', claimed_at = ? where turn_id = ?",
      now,
      next.turnId,
    );

    const payload = JSON.stringify({
      type: 'turn',
      turn: {
        turnId: next.turnId,
        prompt: next.prompt,
        model: next.model,
      },
    });

    let delivered = false;
    for (const ws of sockets) {
      try {
        ws.send(payload);
        delivered = true;
        break;
      } catch {
        try {
          ws.close(1011, 'send_failed');
        } catch {}
      }
    }

    if (!delivered) {
      // Revert to queued so HTTP poll fallback or a reconnecting WS can claim it.
      this.ctx.storage.sql.exec(
        "update pending_turns set status = 'queued', claimed_at = null where turn_id = ?",
        next.turnId,
      );
      return st;
    }

    const updated = this.upsertState(userId, {
      state: 'warm',
      activeTurnId: next.turnId,
      turnDeadlineAt: now + TURN_TIMEOUT_MS,
      lastActivityAt: now,
      idleDeadlineAt: now + IDLE_STOP_MS,
      lastBridgePollAt: now,
    });
    await this.scheduleNextAlarm(updated);
    return updated;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSchema();
    const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return;
      data = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const attachment = ws.deserializeAttachment() as {
      kind?: 'bridge' | 'chat-client';
      userId?: string;
      deviceId?: string;
    } | null;

    if (attachment?.kind === 'chat-client') {
      if (data.type === 'ping') {
        try {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        } catch {}
        return;
      }
      if (data.type === 'chat.typing') {
        this.broadcastToChatClients(
          {
            type: 'chat.typing',
            active: Boolean(data.active),
            ...(typeof data.entryId === 'string' ? { entryId: data.entryId } : {}),
            ts: Date.now(),
          },
          undefined,
          ws,
        );
      }
      return;
    }

    const st = this.getState();
    const userId = attachment?.userId || st?.userId || '';
    if (st && userId && st.userId === userId) {
      this.upsertState(userId, { lastBridgePollAt: Date.now() });
    }

    if (data.type === 'ping') {
      try {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        if (st && (st.state === 'draining' || st.state === 'sleeping')) {
          ws.send(JSON.stringify({ type: 'drain' }));
        }
      } catch {}
      return;
    }

    if (data.type === 'reply') {
      const turnId = typeof data.turnId === 'string' ? data.turnId.trim() : '';
      if (!turnId || !userId) return;
      await this.handleBridgeReply({
        userId,
        turnId,
        ok: data.ok !== false,
        reply: typeof data.reply === 'string' ? data.reply : '',
        error: typeof data.error === 'string' ? data.error : null,
      });
      try {
        ws.send(JSON.stringify({ type: 'reply_ack', turnId }));
      } catch {}
    }
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): Promise<void> {
    try {
      ws.close(code, 'closed');
    } catch {}
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, 'error');
    } catch {}
  }

  private async handleBridgePoll(userId: string): Promise<Record<string, unknown>> {
    const st = this.getState();
    if (!st || st.userId !== userId) return { turn: null };
    if (st.state === 'draining' || st.state === 'sleeping') {
      return { action: 'drain', turn: null };
    }

    const pollNow = Date.now();
    this.upsertState(userId, { lastBridgePollAt: pollNow });

    const next =
      this.ctx.storage.sql
        .exec<PendingTurn>(
          "select turn_id as turnId, prompt, user_text as userText, model, status, created_at as createdAt, claimed_at as claimedAt from pending_turns where status = 'queued' order by created_at asc limit 1",
        )
        .toArray()[0] ?? null;

    if (!next) {
      return { turn: null };
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      "update pending_turns set status = 'claimed', claimed_at = ? where turn_id = ?",
      now,
      next.turnId,
    );
    const updated = this.upsertState(userId, {
      state: 'warm',
      activeTurnId: next.turnId,
      turnDeadlineAt: now + TURN_TIMEOUT_MS,
      lastActivityAt: now,
      idleDeadlineAt: now + IDLE_STOP_MS,
    });
    await this.scheduleNextAlarm(updated);

    return {
      turn: {
        turnId: next.turnId,
        prompt: next.prompt,
        model: next.model,
      },
    };
  }

  private async handleBridgeReply(input: {
    userId: string;
    turnId: string;
    ok: boolean;
    reply?: string;
    error?: string | null;
  }): Promise<{ ok: true }> {
    const st = this.getState();
    if (!st || st.userId !== input.userId) return { ok: true };

    const turnRow =
      this.ctx.storage.sql
        .exec<{ userText: string }>('select user_text as userText from pending_turns where turn_id = ?', input.turnId)
        .toArray()[0] ?? null;

    this.ctx.storage.sql.exec(
      'update pending_turns set status = ? where turn_id = ?',
      input.ok ? 'done' : 'failed',
      input.turnId,
    );

    const reactedForTurn = st.reactedTurnId === input.turnId;
    const resolved = resolveBridgeReply({
      ok: input.ok,
      reply: input.reply,
      error: input.error,
      reactedForTurn,
    });
    const replyText = resolved.replyText;

    if (resolved.suppressed) {
      console.info(
        'imessage_reply_suppressed',
        JSON.stringify({ turnId: input.turnId, reactedForTurn }),
      );
    } else if (resolved.fallbackReason) {
      console.warn(
        'imessage_reply_fallback',
        JSON.stringify({
          turnId: input.turnId,
          ok: input.ok,
          reason: resolved.fallbackReason,
          reactedForTurn,
          error: input.error ? input.error.slice(0, 140) : null,
        }),
      );
    }

    const channel = await this.loadChannel(input.userId);
    if (channel && st.conversationId && replyText) {
      const inkbox = await this.makeInkboxClient(input.userId, channel.identityId);
      if (inkbox) {
        await inkbox.sendMessage(st.conversationId, replyText).catch((err) => {
          console.error('inkbox_send_failed', err instanceof Error ? err.message : String(err));
        });
      }
      this.appendConversationMessage('model', replyText);
    }

    // Feed the completed turn into Eevee's shared MemoryEngine asynchronously (skip fallback nudges).
    if (turnRow?.userText && replyText && !resolved.fallbackReason) {
      const userId = input.userId;
      const userText = turnRow.userText;
      this.ctx.waitUntil(
        (async () => {
          try {
            const apiKey = await resolveVoiceKey(this.env, userId).catch(() => undefined);
            if (!apiKey) return;
            await new MemoryEngine(this.env.DB, userId).ingestSession({
              deviceId: 'imessage',
              apiKey,
              ...(this.env.MEMORY_MODEL?.trim() ? { model: this.env.MEMORY_MODEL.trim() } : {}),
              turns: [
                { source: 'user', text: userText },
                { source: 'model', text: replyText },
              ],
            });
          } catch {
            // Memory reflection is best-effort.
          }
        })(),
      );
    }

    // Prune completed turns older than 1 hour.
    this.ctx.storage.sql.exec(
      "delete from pending_turns where status in ('done', 'failed') and created_at < ?",
      Date.now() - 3_600_000,
    );

    const nextQueued =
      this.ctx.storage.sql
        .exec<{ turnId: string }>("select turn_id as turnId from pending_turns where status = 'queued' order by created_at asc limit 1")
        .toArray()[0] ?? null;

    const now = Date.now();
    const updated = this.upsertState(input.userId, {
      activeTurnId: nextQueued?.turnId ?? null,
      turnDeadlineAt: nextQueued ? now + TURN_TIMEOUT_MS : null,
      reactedTurnId: null,
      lastActivityAt: now,
      idleDeadlineAt: now + IDLE_STOP_MS,
    });
    await this.scheduleNextAlarm(updated);

    if (nextQueued && this.ctx.getWebSockets().length > 0) {
      await this.pushNextTurnOverWebSockets(input.userId, updated);
    }
    return { ok: true };
  }

  private async handleTaskCompleted(input: {
    userId: string;
    taskId: string;
    description: string;
    status: 'completed' | 'failed';
    stdout?: string;
    stderr?: string;
    error?: string | null;
  }): Promise<{ ok: true; sent: boolean }> {
    const channel = await this.loadChannel(input.userId);
    const st = this.getState();
    const conversationId = st?.conversationId ?? channel?.conversationId ?? null;
    if (!channel || channel.enabled !== 1 || !conversationId) {
      return { ok: true, sent: false };
    }
    const inkbox = await this.makeInkboxClient(input.userId, channel.identityId);
    if (!inkbox) return { ok: true, sent: false };

    const apiKey = await resolveVoiceKey(this.env, input.userId).catch(() => undefined);
    const resolvedModel = resolveEdgeGeminiModel(channel.model);
    const recentHistory = this.loadRecentConversationMessages(12);

    const summary = await synthesizeTaskCompletionReply({
      apiKey,
      model: resolvedModel.model,
      thinkingLevel: resolvedModel.thinkingLevel,
      fallbackModel: FALLBACK_EDGE_CHAT_MODEL,
      recentHistory,
      description: input.description,
      status: input.status,
      stdout: input.stdout,
      stderr: input.stderr,
      error: input.error,
    });
    await inkbox.sendMessage(conversationId, summary);
    this.appendConversationMessage('model', summary);
    return { ok: true, sent: true };
  }

  private async handleTaskUpdate(input: { userId: string; message: string }): Promise<{ ok: true; sent: boolean }> {
    const cleaned = stripChatMarkdown(input.message).trim();
    if (!cleaned) return { ok: true, sent: false };
    const channel = await this.loadChannel(input.userId);
    const st = this.getState();
    const conversationId = st?.conversationId ?? channel?.conversationId ?? null;
    if (!channel || channel.enabled !== 1 || !conversationId) {
      return { ok: true, sent: false };
    }
    const inkbox = await this.makeInkboxClient(input.userId, channel.identityId);
    if (!inkbox) return { ok: true, sent: false };
    await inkbox.sendMessage(conversationId, cleaned);
    this.appendConversationMessage('model', cleaned);
    return { ok: true, sent: true };
  }

  private async drainAndStop(userId: string, deleteSandbox = false): Promise<void> {
    const st = this.getState();
    const sandboxId = st?.sandboxId ?? null;
    this.upsertState(userId, {
      state: 'draining',
      activeTurnId: null,
      turnDeadlineAt: null,
      idleDeadlineAt: null,
    });

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(JSON.stringify({ type: 'drain' }));
      } catch {}
      try {
        ws.close(1000, 'draining');
      } catch {}
    }

    if (sandboxId) {
      const boatKey = await userBoatKey(this.env, userId).catch(() => undefined);
      if (boatKey) {
        const boat = new BoatClient(boatKey);
        if (deleteSandbox) {
          await boat.deleteSandbox(sandboxId);
          await this.env.DB.prepare('update imessage_channels set sandbox_id = null, updated_at = ? where user_id = ?')
            .bind(Date.now(), userId)
            .run();
        } else {
          // Graceful drain: SIGTERM the bridge so `agy` flushes cleanly before Boat stops the VM.
          await boat.execSync(sandboxId, EEVEE_BRIDGE_DRAIN_SCRIPT, 8).catch(() => {});
          await boat.stopSandbox(sandboxId);
        }
      }
    }

    const updated = this.upsertState(userId, {
      state: 'sleeping',
      sandboxId: deleteSandbox ? null : sandboxId,
      activeTurnId: null,
      turnDeadlineAt: null,
      reactedTurnId: null,
      idleDeadlineAt: null,
      retentionRefreshAt: deleteSandbox || !sandboxId ? null : Date.now() + RETENTION_REFRESH_MS,
    });
    await this.scheduleNextAlarm(updated);
  }

  private async loadProactiveAccountSettings(userId: string) {
    const row = await this.env.DB.prepare('select settings_json as settingsJson from user_settings where user_id = ?')
      .bind(userId)
      .first<{ settingsJson: string }>()
      .catch(() => null);
    return normalizeAccountSettings(parseSettingsJson(row?.settingsJson));
  }

  private async ensureChatMessagesColumns(): Promise<void> {
    await this.env.DB.prepare(
      `create table if not exists chat_messages (
        id text primary key,
        user_id text not null,
        role text not null,
        text text not null default '',
        source text not null default 'text',
        error text,
        meta_json text,
        created_at integer not null
      )`,
    )
      .run()
      .catch(() => {});
    await this.env.DB.prepare('alter table chat_messages add column meta_json text')
      .run()
      .catch(() => {});
  }

  private async deliverProactiveWebMessage(
    userId: string,
    payload: ProactiveDeliveryPayload,
  ): Promise<void> {
    await this.ensureChatMessagesColumns();
    const meta = {
      alertId: payload.alertId,
      urgency: payload.urgency,
      category: payload.category,
      title: payload.title,
      ...(payload.sourceRef ? { sourceRef: payload.sourceRef } : {}),
      ...(payload.watchId ? { watchId: payload.watchId } : {}),
    };
    const metaJson = JSON.stringify(meta);

    await this.env.DB.prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, 'assistant', ?, 'proactive', null, ?, ?)`,
    )
      .bind(payload.alertId, userId, payload.text, metaJson, payload.createdAt)
      .run();

    this.broadcastToChatClients({
      type: 'chat.upsert',
      messages: [
        {
          id: payload.alertId,
          role: 'assistant',
          text: payload.text,
          source: 'proactive',
          meta,
          at: payload.createdAt,
        },
      ],
    });

    // Keep iMessage history unified and mirror proactive nudges to iMessage when enabled.
    this.appendConversationMessage('model', payload.text);
    const channel = await this.loadChannel(userId).catch(() => null);
    const st = this.getState();
    const conversationId = st?.conversationId ?? channel?.conversationId ?? null;
    if (channel && channel.enabled === 1 && conversationId) {
      const inkbox = await this.makeInkboxClient(userId, channel.identityId).catch(() => null);
      if (inkbox) {
        const plainText = stripChatMarkdown(payload.text, { preserveLinks: false }).trim();
        if (plainText) {
          await inkbox.sendMessage(conversationId, plainText).catch((err) => {
            console.error('proactive_imessage_send_failed', err instanceof Error ? err.message : String(err));
          });
        }
      }
    }
  }

  private async handleProactiveSchedule(userId: string): Promise<{ ok: true; nextCheckAt: number | null }> {
    if (!userId) return { ok: true, nextCheckAt: null };
    const [accountSettings, location] = await Promise.all([
      this.loadProactiveAccountSettings(userId),
      loadUserLocation(this.env.DB, userId).catch(() => null),
    ]);
    const storage = this.getProactiveStorage();
    const now = Date.now();
    const activeWatches = storage.listActiveWatches(now);
    const delayMs = computeNextCheckDelayMs(
      accountSettings.proactive,
      activeWatches,
      now,
      location?.timezone,
    );
    if (delayMs <= 0) {
      const updated = this.upsertState(userId, { proactiveNextCheckAt: null });
      await this.scheduleNextAlarm(updated);
      return { ok: true, nextCheckAt: null };
    }
    const nextCheckAt = now + Math.max(10_000, delayMs);
    const updated = this.upsertState(userId, { proactiveNextCheckAt: nextCheckAt });
    await this.scheduleNextAlarm(updated);
    return { ok: true, nextCheckAt };
  }

  private async handleProactiveCreateWatch(input: {
    userId: string;
    title: string;
    details: string;
    condition?: string | null;
    dueAtIso: string;
    inMinutes?: number;
    inSeconds?: number;
    kind?: string;
    repeatEveryMinutes?: number | null;
    repeatEveryHours?: number | null;
    expiresAtIso?: string | null;
    resolveOnTrigger?: boolean;
    notifyOnExpiry?: boolean;
    sourceRef?: string | null;
  }): Promise<{ ok: boolean; watch?: Record<string, unknown>; error?: string }> {
    const built = buildWatchRecordFromInput(input, Date.now(), 'checkin');
    if (!built.ok) {
      return { ok: false, error: built.error };
    }
    const { watch } = built;
    this.getProactiveStorage().upsertWatch(watch);
    await this.handleProactiveSchedule(input.userId);
    return {
      ok: true,
      watch: {
        id: watch.id,
        kind: watch.kind,
        title: watch.title,
        details: watch.details,
        condition: watch.condition ?? null,
        dueAt: watch.dueAt,
        repeatEveryMinutes: watch.repeatEveryMinutes ?? null,
        repeatEveryHours: watch.repeatEveryHours ?? null,
        expiresAt: watch.expiresAt ?? null,
        resolveOnTrigger: watch.resolveOnTrigger !== false,
        notifyOnExpiry: watch.notifyOnExpiry === true,
        sourceRef: watch.sourceRef,
      },
    };
  }

  private async handleProactiveDeleteWatch(userId: string, watchId: string): Promise<{ ok: boolean }> {
    if (!watchId) return { ok: false };
    const deleted = this.getProactiveStorage().deleteWatch(watchId);
    if (userId) await this.handleProactiveSchedule(userId);
    return { ok: deleted };
  }

  private async handleProactiveStatus(userId: string): Promise<Record<string, unknown>> {
    const st = this.getState();
    const storage = this.getProactiveStorage();
    const accountSettings = userId ? await this.loadProactiveAccountSettings(userId) : null;
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60_000;
    const plans = storage.listSourcePlans();
    const recentAlerts = storage.listRecentAlerts(now - 7 * 24 * 60 * 60_000, 12);
    const activeWatches = storage.listActiveWatches(now);

    return {
      enabled: accountSettings?.proactive.enabled ?? true,
      nextCheckAt: st?.proactiveNextCheckAt ?? null,
      lastCheckAt: st?.lastProactiveCheckAt ?? null,
      sentToday: storage.countSentAlertsSince(dayAgo, true),
      maxDailyAlerts: accountSettings?.proactive.maxDailyAlerts ?? 3,
      watchedSources: plans.filter((p) => p.enabled).length,
      sources: plans.map((p) => ({
        connectionId: p.connectionId,
        serverName: p.serverName,
        enabled: p.enabled,
        calls: p.calls.length,
        failureCount: p.failureCount,
        backoffUntil: p.backoffUntil,
      })),
      activeWatches: activeWatches.map((w) => ({
        id: w.id,
        kind: w.kind,
        title: w.title,
        details: w.details,
        condition: w.condition ?? null,
        dueAt: w.dueAt,
        repeatEveryMinutes: w.repeatEveryMinutes ?? null,
        repeatEveryHours: w.repeatEveryHours ?? null,
        expiresAt: w.expiresAt ?? null,
        resolveOnTrigger: w.resolveOnTrigger !== false,
        notifyOnExpiry: w.notifyOnExpiry === true,
      })),
      recentAlerts,
    };
  }

  private async loadUpcomingPhysicalCalendarEvents(
    userId: string,
    sources: ConnectedMcpSource[],
    nowMs: number,
  ): Promise<LeaveNowEvent[]> {
    const calendarTool = sources
      .flatMap((source) =>
        source.readOnlyTools.map((tool) => ({
          sourceName: source.name,
          tool,
        })),
      )
      .find(({ sourceName, tool }) => {
        const hay = `${sourceName} ${tool.name} ${tool.qualifiedName}`.toLowerCase();
        const isCalendar = /\bcal(?:endar)?\b|gcal|agenda/.test(hay);
        const isListEvents = /(?:list|get|upcoming|agenda|search|find)[_-]?events?\b|^events?$/.test(
          tool.name.toLowerCase(),
        );
        return isCalendar && isListEvents;
      })?.tool;

    if (!calendarTool) return [];

    const startIso = new Date(nowMs).toISOString();
    const endIso = new Date(nowMs + 2 * 60 * 60_000).toISOString();
    const props =
      calendarTool.inputSchema &&
      typeof calendarTool.inputSchema === 'object' &&
      calendarTool.inputSchema.properties &&
      typeof calendarTool.inputSchema.properties === 'object'
        ? (calendarTool.inputSchema.properties as Record<string, unknown>)
        : {};

    const args: Record<string, unknown> = {};
    if ('calendarId' in props) args.calendarId = 'primary';
    if ('timeMin' in props) args.timeMin = startIso;
    else if ('startTime' in props) args.startTime = startIso;
    else if ('startDate' in props) args.startDate = startIso;
    else if ('start' in props) args.start = startIso;
    if ('timeMax' in props) args.timeMax = endIso;
    else if ('endTime' in props) args.endTime = endIso;
    else if ('endDate' in props) args.endDate = endIso;
    else if ('end' in props) args.end = endIso;
    if ('singleEvents' in props) args.singleEvents = true;
    if ('orderBy' in props) args.orderBy = 'startTime';
    if ('maxResults' in props) args.maxResults = 10;
    else if ('limit' in props) args.limit = 10;

    try {
      const res = await Promise.race([
        callCloudMcpTool(this.env, userId, calendarTool.qualifiedName, args),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_500)),
      ]);
      if (!res || res.isError) return [];

      const unwrapItems = (raw: unknown): unknown[] => {
        if (Array.isArray(raw)) return raw;
        if (!raw || typeof raw !== 'object') return [];
        const obj = raw as Record<string, unknown>;
        if (Array.isArray(obj.items)) return obj.items;
        if (Array.isArray(obj.events)) return obj.events;
        if (Array.isArray(obj.data)) return obj.data;
        if (Array.isArray(obj.content)) {
          const collected: unknown[] = [];
          for (const part of obj.content) {
            if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
              try {
                collected.push(...unwrapItems(JSON.parse((part as { text: string }).text)));
              } catch {
                // Non-JSON text chunk; ignore.
              }
            }
          }
          return collected;
        }
        return [];
      };

      const rawEvents = unwrapItems(res.result);
      const events: LeaveNowEvent[] = [];
      for (const entry of rawEvents) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const ev = entry as Record<string, unknown>;
        const rawLocation =
          typeof ev.location === 'string'
            ? ev.location
            : typeof ev.where === 'string'
              ? ev.where
              : typeof ev.place === 'string'
                ? ev.place
                : null;
        if (!isPhysicalEventLocation(rawLocation)) continue;

        const startObj = ev.start && typeof ev.start === 'object' ? (ev.start as Record<string, unknown>) : null;
        const rawStart =
          (typeof startObj?.dateTime === 'string' ? startObj.dateTime : null) ??
          (typeof ev.startTime === 'string' ? ev.startTime : null) ??
          (typeof ev.start === 'string' ? ev.start : null);
        if (!rawStart) continue;
        const startAtMs = Date.parse(rawStart);
        if (!Number.isFinite(startAtMs) || startAtMs <= nowMs || startAtMs > nowMs + 2 * 60 * 60_000) continue;

        const title =
          (typeof ev.summary === 'string' && ev.summary.trim()) ||
          (typeof ev.title === 'string' && ev.title.trim()) ||
          (typeof ev.subject === 'string' && ev.subject.trim()) ||
          'your appointment';
        const id =
          (typeof ev.id === 'string' && ev.id.trim()) ||
          (typeof ev.eventId === 'string' && ev.eventId.trim()) ||
          (typeof ev.uid === 'string' && ev.uid.trim()) ||
          `${title.toLowerCase().slice(0, 40)}:${startAtMs}`;

        events.push({
          id,
          title,
          startAtMs,
          location: rawLocation,
        });
      }
      return events;
    } catch {
      return [];
    }
  }

  private async handleProactiveCheck(userId: string, force = false): Promise<ProactiveRunSummary> {
    if (!userId) {
      return {
        ok: false,
        skippedReason: 'missing_user',
        checkedSources: 0,
        plannedSources: 0,
        newDeltas: 0,
        dueWatches: 0,
        triaged: false,
        candidates: 0,
        sent: 0,
        alerts: [],
        errors: [],
      };
    }
    if (this.proactiveCheckInFlight) {
      return {
        ok: true,
        skippedReason: 'already_running',
        checkedSources: 0,
        plannedSources: 0,
        newDeltas: 0,
        dueWatches: 0,
        triaged: false,
        candidates: 0,
        sent: 0,
        alerts: [],
        errors: [],
      };
    }

    this.proactiveCheckInFlight = true;
    const now = Date.now();
    const storage = this.getProactiveStorage();
    try {
      const accountSettings = await this.loadProactiveAccountSettings(userId);
      const [adapter, sources, location, memoryContext, recentChatRows] = await Promise.all([
        resolveProactiveModelAdapter(this.env, userId, { settings: accountSettings }),
        listConnectedMcpSources(this.env, userId, isReadOnlyCandidate).catch(() => []),
        loadUserLocation(this.env.DB, userId).catch(() => null),
        new MemoryEngine(this.env.DB, userId).buildSessionMemoryContext({ maxRecentItems: 8 }).catch(() => ''),
        this.env.DB.prepare(
          'select role, text, created_at as createdAt from chat_messages where user_id = ? order by created_at desc limit 8',
        )
          .bind(userId)
          .all<{ role: string; text: string; createdAt: number }>()
          .then((r) => (r.results ?? []).reverse())
          .catch(() => []),
      ]);

      if (!adapter) {
        // Timers and plain reminders need no model: ring them anyway, and wake for the next one on time.
        const rung = await deliverDueDirectReminders({
          storage,
          now,
          onDeliver: (payload) => this.deliverProactiveWebMessage(userId, payload),
        });
        const nextReminderAt = storage
          .listActiveWatches(Date.now())
          .filter((w) => isZeroLlmReminder(w))
          .reduce<number | null>((min, w) => (min === null || w.dueAt < min ? w.dueAt : min), null);
        const candidates = [
          ...(nextReminderAt !== null ? [nextReminderAt] : []),
          ...(accountSettings.proactive.enabled ? [now + 30 * 60_000] : []),
        ];
        const updated = this.upsertState(userId, {
          lastProactiveCheckAt: now,
          proactiveNextCheckAt: candidates.length > 0 ? Math.max(Date.now() + 1_000, Math.min(...candidates)) : null,
        });
        await this.scheduleNextAlarm(updated);
        return {
          ok: true,
          skippedReason: 'no_model_key',
          checkedSources: 0,
          plannedSources: 0,
          newDeltas: 0,
          dueWatches: rung.length,
          triaged: false,
          candidates: 0,
          sent: rung.length,
          alerts: rung,
          errors: [],
        };
      }

      const memoryEngine = new MemoryEngine(this.env.DB, userId);
      const isMorningPulse = detectAmbientPulseWindow(now, location?.timezone) === 'morning';
      const [weather, activeMemoryItems, upcomingPhysicalEvents] = await Promise.all([
        location
          ? fetchFastWeather(location, {
              timeoutMs: 800,
              waitUntil: (p) => this.ctx.waitUntil(p),
            }).catch(() => null)
          : Promise.resolve(null),
        isMorningPulse ? memoryEngine.listActiveItems({ limit: 15 }).catch(() => []) : Promise.resolve([]),
        this.loadUpcomingPhysicalCalendarEvents(userId, sources, now).catch(() => []),
      ]);
      const { timeContext, ambientContext } = buildAmbientContextStrings({ location, weather });
      const openLoopsBlock = isMorningPulse ? formatOpenLoopsForPulse(activeMemoryItems, 5) : '';
      const effectiveMemoryContext =
        openLoopsBlock && !memoryContext.includes(openLoopsBlock)
          ? [memoryContext.trim(), openLoopsBlock].filter(Boolean).join('\n\n')
          : memoryContext;
      const leaveNow =
        upcomingPhysicalEvents.length > 0
          ? {
              events: upcomingPhysicalEvents,
              weather: weather
                ? {
                    ...(weather.rainChancePct !== undefined ? { rainChancePct: weather.rainChancePct } : {}),
                    ...(weather.condition ? { condition: weather.condition } : {}),
                  }
                : null,
              getTravelMinutes: async (destination: string): Promise<LeaveNowTravelEstimate | null> => {
                try {
                  const res = await executeGetTravelTime(
                    this.env,
                    userId,
                    { destination, mode: 'driving' },
                    { location, now },
                  );
                  if (!res || res.error) return null;
                  if (
                    typeof res.durationSeconds === 'number' &&
                    Number.isFinite(res.durationSeconds) &&
                    res.durationSeconds > 0
                  ) {
                    const minutes = Math.max(1, Math.round(res.durationSeconds / 60));
                    const delay = typeof res.trafficDelayMinutes === 'number' ? res.trafficDelayMinutes : 0;
                    return {
                      minutes,
                      ...(delay >= 5 ? { trafficNote: `${delay} min traffic delay` } : {}),
                    };
                  }
                  if (typeof res.summary === 'string') {
                    const match = /(\d{1,3})\s*(?:min|minute)/i.exec(res.summary);
                    if (match) {
                      const minutes = Number(match[1]);
                      if (Number.isFinite(minutes) && minutes > 0) {
                        return { minutes };
                      }
                    }
                  }
                  return null;
                } catch {
                  return null;
                }
              },
            }
          : undefined;
      const readMemoryTools = MEMORY_LIVE_TOOLS.filter((t) => t.name === 'recall_memory').map((t) => ({
        name: String(t.name),
        description: String(t.description ?? ''),
        parameters: (t.parameters as Record<string, unknown>) ?? { type: 'object', properties: {} },
      }));

      // Merge recent web chat + iMessage history so Eevee knows what the user already handled on any surface.
      const imessageRows = this.loadRecentConversationMessages(8).map((m) => ({
        role: m.role === 'model' ? 'assistant' : 'user',
        text: m.text,
        createdAt: m.createdAt ?? now,
      }));
      const mergedChatMap = new Map<string, { role: string; text: string; createdAt: number }>();
      for (const row of [...recentChatRows, ...imessageRows]) {
        const key = `${row.role}:${row.text.trim().slice(0, 120)}`;
        const prev = mergedChatMap.get(key);
        if (!prev || row.createdAt > prev.createdAt) {
          mergedChatMap.set(key, row);
        }
      }
      const mergedRecentChat = [...mergedChatMap.values()]
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(-10);

      const summary = await runProactiveCheck({
        adapter,
        storage,
        settings: accountSettings.proactive,
        sources,
        callMcpTool: (qualifiedName, args) => callCloudMcpTool(this.env, userId, qualifiedName, args),
        memoryTools: readMemoryTools,
        executeMemoryTool: async (name, args) => {
          if (!isMemoryToolName(name)) return { error: `Unknown memory tool: ${name}` };
          const outcome = await executeMemoryTool(memoryEngine, name, args, 'proactive');
          return typeof outcome.result === 'object' && outcome.result !== null && !Array.isArray(outcome.result)
            ? (outcome.result as Record<string, unknown>)
            : { result: outcome.result };
        },
        memoryContext: effectiveMemoryContext,
        timeContext,
        ...(ambientContext ? { ambientContext } : {}),
        ...(location?.timezone ? { timeZone: location.timezone } : {}),
        ...(leaveNow ? { leaveNow } : {}),
        recentChatMessages: mergedRecentChat,
        onDeliver: (payload) => this.deliverProactiveWebMessage(userId, payload),
        force,
        now,
      });

      const activeWatches = storage.listActiveWatches(Date.now());
      const delayMs = computeNextCheckDelayMs(
        accountSettings.proactive,
        activeWatches,
        Date.now(),
        location?.timezone,
      );
      const updated = this.upsertState(userId, {
        lastProactiveCheckAt: now,
        proactiveNextCheckAt: delayMs > 0 ? Date.now() + delayMs : null,
      });
      await this.scheduleNextAlarm(updated);
      return summary;
    } finally {
      this.proactiveCheckInFlight = false;
    }
  }

  private async handleProactiveFeedback(input: {
    userId: string;
    alertId: string;
    status: ProactiveAlertStatus;
  }): Promise<{ ok: boolean }> {
    const allowed: ProactiveAlertStatus[] = ['dismissed', 'snoozed', 'resolved'];
    if (!input.alertId || !allowed.includes(input.status)) {
      return { ok: false };
    }
    const updated = this.getProactiveStorage().updateAlertStatus(input.alertId, input.status);

    // Reflect dismissal in D1 chat_messages.meta_json and sync across open web/desktop tabs.
    if (input.userId && input.status === 'dismissed') {
      await this.ensureChatMessagesColumns();
      const row = await this.env.DB.prepare(
        'select id, role, text, source, meta_json as metaJson, created_at as at from chat_messages where user_id = ? and id = ?',
      )
        .bind(input.userId, input.alertId)
        .first<{ id: string; role: string; text: string; source: string; metaJson: string | null; at: number }>()
        .catch(() => null);
      if (row) {
        let meta: Record<string, unknown> = {};
        try {
          if (row.metaJson) meta = JSON.parse(row.metaJson) as Record<string, unknown>;
        } catch {}
        meta.dismissed = true;
        await this.env.DB.prepare('update chat_messages set meta_json = ? where user_id = ? and id = ?')
          .bind(JSON.stringify(meta), input.userId, input.alertId)
          .run()
          .catch(() => {});
        this.broadcastToChatClients({
          type: 'chat.upsert',
          messages: [
            {
              id: row.id,
              role: 'assistant',
              text: row.text,
              source: 'proactive',
              meta,
              at: row.at,
            },
          ],
        });
      }
    }

    return { ok: updated };
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    let st = this.getState();
    if (!st) return;

    const now = Date.now();

    // 1. Flush 800ms inbound burst buffer if due.
    if (st.coalesceAt !== null && now >= st.coalesceAt) {
      st = await this.flushInboundBuffer(st);
    }

    // 2. Typing indicator heartbeat + turn deadline check while a turn is active.
    if (st.activeTurnId !== null) {
      if (st.turnDeadlineAt !== null && now >= st.turnDeadlineAt) {
        this.ctx.storage.sql.exec("update pending_turns set status = 'failed' where turn_id = ?", st.activeTurnId);
        const channel = await this.loadChannel(st.userId);
        if (channel && st.conversationId) {
          const inkbox = await this.makeInkboxClient(st.userId, channel.identityId);
          if (inkbox) {
            await inkbox
              .sendMessage(st.conversationId, 'took too long on that one — try sending that again.')
              .catch(() => {});
          }
        }
        st = this.upsertState(st.userId, { state: 'sleeping', activeTurnId: null, turnDeadlineAt: null, reactedTurnId: null });
      } else if ((st.lastTypingAt ?? 0) + TYPING_HEARTBEAT_MS <= now) {
        const channel = await this.loadChannel(st.userId);
        if (channel && st.conversationId) {
          const inkbox = await this.makeInkboxClient(st.userId, channel.identityId);
          if (inkbox) {
            this.ctx.waitUntil(inkbox.sendTyping(st.conversationId));
          }
        }
        st = this.upsertState(st.userId, { lastTypingAt: now });
      }
    }

    // 3. 10-minute idle auto-stop with graceful bridge drain.
    if (
      (st.state === 'warm' || st.state === 'waking') &&
      st.activeTurnId === null &&
      st.coalesceAt === null &&
      st.idleDeadlineAt !== null &&
      now >= st.idleDeadlineAt
    ) {
      await this.drainAndStop(st.userId, false);
      return;
    }

    // 4. 10-day stopped-disk retention touch so Boat's 14-day cleanup never evicts the disk.
    if (st.state === 'sleeping' && st.sandboxId && st.retentionRefreshAt !== null && now >= st.retentionRefreshAt) {
      const boatKey = await userBoatKey(this.env, st.userId).catch(() => undefined);
      if (boatKey) {
        const boat = new BoatClient(boatKey);
        try {
          await boat.resumeSandbox(st.sandboxId);
          await boat.waitReady(st.sandboxId, 60_000);
          await boat.stopSandbox(st.sandboxId);
        } catch {
          // If already expired, clear sandboxId so next text recreates cleanly.
          st = this.upsertState(st.userId, { sandboxId: null, retentionRefreshAt: null });
        }
      }
      st = this.upsertState(st.userId, {
        retentionRefreshAt: st.sandboxId ? Date.now() + RETENTION_REFRESH_MS : null,
      });
    }

    // 5. Proactive web-chat check when due (skipped while an inbound iMessage turn is active).
    if (
      st.proactiveNextCheckAt !== null &&
      Date.now() >= st.proactiveNextCheckAt &&
      st.activeTurnId === null &&
      !this.edgeTurnInFlight &&
      !this.proactiveCheckInFlight
    ) {
      await this.handleProactiveCheck(st.userId, false).catch((err) => {
        console.error('proactive_check_failed', err instanceof Error ? err.message : String(err));
      });
      st = this.getState() ?? st;
    }

    await this.scheduleNextAlarm(st);
  }
}
