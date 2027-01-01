/**
 * Durable server-side chat turn execution for Eevee.
 *
 * Unlike fragile client-driven SSE streams where a phone lock or Wi-Fi drop aborts the
 * reply and renders an error bubble, durable turns load conversation context directly from
 * D1, run inside the user's `TextSession` Durable Object with automatic retry on transient
 * failures, persist Eevee's reply straight to D1, and deliver it to every device via
 * WebSocket (`chat.upsert` + `chat.turn`) and APNs push notifications.
 */

import {
  computeChatTurnCredits,
  normalizeDesktopContext,
  parseReplyTo,
  withReplyContext,
  type ChatLinkAttachment,
  type DesktopClientAction,
  type InputRequestView,
  type McpConnectRequestView,
  type ReplyTo,
  type UserLocation,
} from '@eevee/shared';
import {
  maybeScheduleBulkFlush,
  recordUsageEvent,
} from '../billing/store.js';
import { parseStoredLocation } from '../context/ambient.js';
import { ensureD1Columns } from '../db-schema.js';
import type { Env } from '../env.js';
import { resolveVoiceKey } from '../live/interactions.js';
import { parseSettingsJson } from '../settings.js';
import { runUnifiedChatTurn, type StartedTaskNotice, type UnifiedChatInput, type UnifiedChatInputMessage } from './agent.js';
import { withStoredChatImages } from './attachments.js';

export const MAX_DURABLE_TURN_ATTEMPTS = 4;
export const DURABLE_TURN_STALE_MS = 75_000;
const HISTORY_MESSAGE_LIMIT = 20;

export interface DurableTurnInput {
  env: Env;
  userId: string;
  userMessageId: string;
  replyId: string;
  mode?: 'auto' | 'fast' | 'deep';
  timeZone?: string;
  location?: UserLocation | null;
  serverOrigin?: string;
  desktopContext?: unknown;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Optional callback when Eevee delivers a short message mid-turn (e.g. "on it" before MCP tools). */
  onMessageSent?: (message: PersistedAssistantMessage) => void;
  /** Optional callback when Eevee pauses typing to run tools (false) or resumes composing (true). */
  onTypingChange?: (typing: boolean) => void;
  /** Pre-loaded DO proactive context + warm route so turns inside `TextSession` skip self-RPCs. */
  proactiveContext?: UnifiedChatInput['proactiveContext'];
  /** Direct callback to persist `warmRoute` in `TextSession` memory without a self-RPC. */
  onWarmRoute?: UnifiedChatInput['onWarmRoute'];
  /** Optional dependency injection for unit tests. */
  runChatTurnImpl?: typeof runUnifiedChatTurn;
  resolveApiKeyImpl?: (env: Env, userId: string) => Promise<string | undefined>;
}

export interface PersistedAssistantMessage {
  id: string;
  role: 'assistant';
  text: string;
  source: 'text';
  at: number;
  meta?: {
    replyTo?: ReplyTo;
    links?: ChatLinkAttachment[];
  };
}

export type DurableTurnOutcome =
  | {
      ok: true;
      assistantMessage: PersistedAssistantMessage | null;
      assistantMessages: PersistedAssistantMessage[];
      startedTasks: StartedTaskNotice[];
      inputRequests: InputRequestView[];
      mcpRequests: McpConnectRequestView[];
      clientActions: DesktopClientAction[];
      pushText: string | null;
    }
  | {
      ok: false;
      retryable: boolean;
      error: string;
    };

export function durableTurnRetryDelayMs(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(2_000 * 2 ** (n - 1), 15_000);
}

export function isRetryableTurnError(message: string | undefined): boolean {
  if (!message) return true;
  const lower = message.toLowerCase();
  if (
    lower.includes('not configured') ||
    lower.includes('unauthorized') ||
    lower.includes('payment_required') ||
    lower.includes('subscription') ||
    lower.includes('plan limit') ||
    lower.includes('invalid api key')
  ) {
    return false;
  }
  return true;
}

function parseMetaJson(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function ensureChatMessagesTable(db: D1Database): Promise<void> {
  await db
    .prepare(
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
  await ensureD1Columns(db, 'chat_messages', [['meta_json', 'text']]).catch(() => {});
}

/** Loads recent clean conversation turns from D1 (including R2 image bytes for recent user photos). */
export async function loadDurableChatHistory(
  env: Env,
  userId: string,
  limit = HISTORY_MESSAGE_LIMIT,
): Promise<UnifiedChatInputMessage[]> {
  await ensureChatMessagesTable(env.DB);
  const { results } = await env.DB.prepare(
    `select id, role, text, meta_json as metaJson, created_at as createdAt
     from chat_messages
     where user_id = ?
       and role in ('user', 'assistant', 'model')
       and (error is null or error = '')
     order by created_at desc, id desc
     limit ?`,
  )
    .bind(userId, limit)
    .all<{ id: string; role: string; text: string; metaJson: string | null; createdAt: number }>();

  const rows = (results ?? []).slice().reverse();
  const rawMessages: Array<UnifiedChatInputMessage & { attachmentIds?: string[] }> = [];

  for (const row of rows) {
    const meta = parseMetaJson(row.metaJson);
    const replyTo = parseReplyTo(meta?.replyTo);
    const isAssistant = row.role === 'assistant' || row.role === 'model';
    const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : undefined;
    if (isAssistant) {
      const text = typeof row.text === 'string' ? row.text : '';
      if (!text.trim()) continue;
      rawMessages.push({
        id: row.id,
        role: 'model',
        text,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(replyTo ? { replyTo } : {}),
      });
    } else {
      const text = typeof row.text === 'string' ? row.text : '';
      const rawImages = Array.isArray(meta?.images) ? meta.images : [];
      const attachmentIds = rawImages.flatMap((img) => {
        const id = (img as { attachmentId?: unknown } | null)?.attachmentId;
        return typeof id === 'string' && id.trim() ? [id.trim()] : [];
      });
      if (!text.trim() && attachmentIds.length === 0) continue;
      rawMessages.push({
        id: row.id,
        role: 'user',
        text: withReplyContext(text, replyTo),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      });
    }
  }

  return withStoredChatImages(env, userId, rawMessages).catch(() => rawMessages);
}

/** Runs one durable chat turn end-to-end, persisting the assistant message directly to D1. */
export async function executeDurableChatTurn(input: DurableTurnInput): Promise<DurableTurnOutcome> {
  const { env, userId, userMessageId, replyId } = input;
  const resolveApiKey =
    input.resolveApiKeyImpl ?? ((e: Env, uid: string) => resolveVoiceKey(e, uid).catch(() => undefined));
  const runChatTurn = input.runChatTurnImpl ?? runUnifiedChatTurn;

  const [settingsRow, apiKey, history] = await Promise.all([
    env.DB.prepare('select settings_json from user_settings where user_id = ?')
      .bind(userId)
      .first<{ settings_json: string }>()
      .catch(() => null),
    resolveApiKey(env, userId),
    loadDurableChatHistory(env, userId),
  ]);

  if (!apiKey) {
    return {
      ok: false,
      retryable: false,
      error: 'Hosted chat is temporarily unavailable on this server.',
    };
  }
  if (history.length === 0) {
    return {
      ok: false,
      retryable: true,
      error: 'Chat history not yet visible.',
    };
  }

  const parsedSettings = parseSettingsJson(settingsRow?.settings_json);
  const resolvedLocation = input.location ?? parseStoredLocation(parsedSettings.lastLocation);
  const desktopContext = normalizeDesktopContext(input.desktopContext);
  const mode = input.mode === 'deep' ? 'deep' : input.mode === 'fast' ? 'fast' : 'auto';
  const startedAt = Date.now();
  const earlyPersistedById = new Map<string, PersistedAssistantMessage>();

  const persistAssistantMessage = async (
    msgId: string,
    text: string,
    msgAt: number,
    meta?: PersistedAssistantMessage['meta'],
  ): Promise<PersistedAssistantMessage> => {
    await ensureChatMessagesTable(env.DB);
    const persisted: PersistedAssistantMessage = {
      id: msgId,
      role: 'assistant',
      text,
      source: 'text',
      at: msgAt,
      ...(meta ? { meta } : {}),
    };
    await env.DB.prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, 'assistant', ?, 'text', null, ?, ?)
       on conflict(id) do update set
         text = excluded.text,
         error = null,
         meta_json = excluded.meta_json
       where chat_messages.user_id = excluded.user_id`,
    )
      .bind(msgId, userId, text.slice(0, 64_000), meta ? JSON.stringify(meta) : null, msgAt)
      .run();
    return persisted;
  };

  try {
    const result = await runChatTurn({
      env,
      userId,
      apiKey,
      messages: history,
      mode,
      location: resolvedLocation,
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      ...(input.serverOrigin ? { serverOrigin: input.serverOrigin } : {}),
      ...(desktopContext ? { desktopContext } : {}),
      ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
      ...(input.onTypingChange ? { onTypingChange: input.onTypingChange } : {}),
      ...(input.proactiveContext ? { proactiveContext: input.proactiveContext } : {}),
      ...(input.onWarmRoute ? { onWarmRoute: input.onWarmRoute } : {}),
      onSendMessage: async (msg, index) => {
        const msgId = index === 0 ? replyId : `${replyId}:${index + 1}`;
        const msgAt = Date.now() + index;
        const meta = msg.replyTo ? { replyTo: msg.replyTo } : undefined;
        const persisted = await persistAssistantMessage(msgId, msg.text, msgAt, meta);
        earlyPersistedById.set(msgId, persisted);
        input.onMessageSent?.(persisted);
      },
    });

    const telemetry = {
      userMessageId,
      replyId,
      modelUsed: result.modelUsed,
      thinkingLevel: result.thinkingLevel,
      ok: result.ok,
      replyChars: result.reply.length,
      roundsUsed: result.roundsUsed,
      toolCallsUsed: result.toolCallsUsed,
      linksCount: result.links?.length ?? 0,
      tasksCount: result.startedTasks.length,
      inputRequestsCount: result.inputRequests.length,
      mcpRequestsCount: result.mcpRequests?.length ?? 0,
      durationMs: Date.now() - startedAt,
      ...(result.error ? { error: result.error } : {}),
    };

    if (!result.ok) {
      console.error('[durable-turn] failed', JSON.stringify(telemetry));
      return {
        ok: false,
        retryable: isRetryableTurnError(result.error),
        error: result.error ?? 'Chat agent failed.',
      };
    }

    const links = result.links ?? [];
    const mcpRequests = result.mcpRequests ?? [];
    const clientActions = result.clientActions ?? [];
    const rawMessages =
      result.messages && result.messages.length > 0
        ? result.messages.filter((m) => m.text.trim().length > 0)
        : result.reply.trim().length > 0
          ? [{ text: result.reply, ...(result.replyTo ? { replyTo: result.replyTo } : {}) }]
          : [];
    const hasVisibleOutcome =
      rawMessages.length > 0 ||
      links.length > 0 ||
      result.startedTasks.length > 0 ||
      result.inputRequests.length > 0 ||
      mcpRequests.length > 0;

    if (!hasVisibleOutcome) {
      console.error('[durable-turn] empty_reply', JSON.stringify(telemetry));
      return {
        ok: false,
        retryable: true,
        error: 'Model returned an empty response.',
      };
    }

    let earliestCardAt = Infinity;
    for (const card of [...result.inputRequests, ...mcpRequests]) {
      if (typeof card.createdAt === 'number' && card.createdAt < earliestCardAt) {
        earliestCardAt = card.createdAt;
      }
    }
    const rawReplyAt = Date.now();
    const messageCount = Math.max(rawMessages.length, links.length > 0 ? 1 : 0);
    const replyAt = Number.isFinite(earliestCardAt)
      ? Math.min(rawReplyAt, earliestCardAt - Math.max(1, messageCount))
      : rawReplyAt;

    const assistantMessages: PersistedAssistantMessage[] = [];
    if (rawMessages.length > 0 || links.length > 0) {
      await ensureChatMessagesTable(env.DB);
      const toPersist =
        rawMessages.length > 0
          ? rawMessages
          : [{ text: '', ...(result.replyTo ? { replyTo: result.replyTo } : {}) }];

      for (let i = 0; i < toPersist.length; i += 1) {
        const msg = toPersist[i]!;
        const isLast = i === toPersist.length - 1;
        const msgId = i === 0 ? replyId : `${replyId}:${i + 1}`;
        const early = earlyPersistedById.get(msgId);
        const msgLinks = isLast && links.length > 0 ? links : undefined;
        if (early && !msgLinks) {
          assistantMessages.push(early);
          continue;
        }
        const msgAt = early ? early.at : replyAt + i;
        const meta =
          msg.replyTo || msgLinks
            ? {
                ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
                ...(msgLinks ? { links: msgLinks } : {}),
              }
            : undefined;
        const persisted = await persistAssistantMessage(msgId, msg.text, msgAt, meta);
        assistantMessages.push(persisted);
      }
    }

    const chatCredits = computeChatTurnCredits({
      inputTokens: result.usage?.inputTokens ?? 0,
      outputTokens: result.usage?.outputTokens ?? 0,
      roundsUsed: result.roundsUsed,
    });
    const metered = await recordUsageEvent(env.DB, {
      userId,
      idempotencyKey: `chat:${userMessageId}`,
      kind: 'chat',
      credits: chatCredits,
      rawQuantity: (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0),
      model: result.modelUsed,
      meta: {
        turnId: userMessageId,
        roundsUsed: result.roundsUsed,
        toolCallsUsed: result.toolCallsUsed,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    }).catch(() => null);
    if (metered && input.waitUntil) {
      maybeScheduleBulkFlush(env, userId, metered.pendingCount, input.waitUntil);
    }

    console.info('[durable-turn] done', JSON.stringify(telemetry));

    const pushText =
      assistantMessages
        .map((m) => m.text.trim())
        .filter(Boolean)
        .join('\n') ||
      (links.length > 0 ? `Sent ${links[0]!.title}` : null);

    return {
      ok: true,
      assistantMessage: assistantMessages[0] ?? null,
      assistantMessages,
      startedTasks: result.startedTasks,
      inputRequests: result.inputRequests,
      mcpRequests,
      clientActions,
      pushText,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[durable-turn] threw', JSON.stringify({ userMessageId, replyId, error: msg }));
    return {
      ok: false,
      retryable: isRetryableTurnError(msg),
      error: msg,
    };
  }
}
