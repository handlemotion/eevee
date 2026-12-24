/**
 * Cross-channel notification helpers for task updates, pauses, secure input requests, and completions.
 *
 * Ensures Eevee speaks proactively in Web/Desktop chat (`chat_messages` + `/chat/broadcast` WebSocket)
 * whenever a task sends an update, pauses needing user action
 * ("I need you to click yes on gmail"), requests a secure input, or finishes.
 */

import {
  parseChatLinks,
  stripChatMarkdown,
  type ChatFileAttachment,
  type ChatLinkAttachment,
  type InputRequestView,
  type McpConnectRequestView,
} from '@eevee/shared';
import { ensureD1Columns } from '../db-schema.js';
import type { Env } from '../env.js';
import { sendPush } from '../push/apns.js';

export type { ChatFileAttachment, ChatLinkAttachment };

export interface ChatImageAttachment {
  id: string;
  title: string;
  mimeType?: string;
  url?: string;
  taskId?: string;
  artifactId?: string;
}

const ensuredChatDbs = new WeakSet<D1Database>();

async function ensureChatMessagesTable(db: D1Database): Promise<void> {
  if (ensuredChatDbs.has(db)) return;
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
    .run();
  await ensureD1Columns(db, 'chat_messages', [['meta_json', 'text']]);
  ensuredChatDbs.add(db);
}

/** Broadcasts a realtime WebSocket event to all connected Web/Desktop chat clients for `userId`. */
export async function broadcastUserChatEvent(
  env: Env,
  userId: string,
  event: Record<string, unknown>,
  excludeDeviceId?: string,
): Promise<void> {
  if (!env.TEXT_SESSIONS) return;
  const stub = env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`));
  await stub
    .fetch('https://text-session/chat/broadcast', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        event,
        ...(excludeDeviceId ? { excludeDeviceId } : {}),
      }),
    })
    .catch(() => {});
}

/**
 * Persists an Eevee assistant message into `chat_messages` and broadcasts `chat.upsert`
 * so Web and Desktop chat windows show Eevee's update immediately.
 */
export async function postEeveeChatMessage(
  env: Env,
  userId: string,
  text: string,
  opts?: {
    id?: string;
    images?: ChatImageAttachment[];
    files?: ChatFileAttachment[];
    links?: ChatLinkAttachment[];
    urgency?: 'timely' | 'urgent' | 'critical';
  },
): Promise<{ id: string; at: number } | null> {
  const cleaned = stripChatMarkdown(text, { preserveLinks: true }).trim();
  const images = (opts?.images ?? []).filter(
    (img) => Boolean(img?.id) && Boolean(img.url || (img.taskId && img.artifactId)),
  );
  const files = (opts?.files ?? []).filter(
    (file) => Boolean(file?.id) && Boolean(file.title) && Boolean(file.url || (file.taskId && file.artifactId)),
  );
  const links = parseChatLinks(opts?.links);
  if (!cleaned && images.length === 0 && files.length === 0 && links.length === 0) return null;
  const deterministicId = typeof opts?.id === 'string' && opts.id.trim() ? opts.id.trim() : null;
  const id = deterministicId ?? crypto.randomUUID();
  const at = Date.now();
  const meta =
    images.length > 0 || files.length > 0 || links.length > 0
      ? {
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
          ...(links.length > 0 ? { links } : {}),
        }
      : undefined;
  let inserted = true;
  try {
    await ensureChatMessagesTable(env.DB);
    const verb = deterministicId ? 'insert or ignore' : 'insert';
    const res = meta
      ? await env.DB.prepare(
          `${verb} into chat_messages (id, user_id, role, text, source, error, meta_json, created_at) values (?, ?, ?, ?, ?, null, ?, ?)`,
        )
          .bind(id, userId, 'assistant', cleaned.slice(0, 16_000), 'text', JSON.stringify(meta), at)
          .run()
      : await env.DB.prepare(
          `${verb} into chat_messages (id, user_id, role, text, source, error, created_at) values (?, ?, ?, ?, ?, null, ?)`,
        )
          .bind(id, userId, 'assistant', cleaned.slice(0, 16_000), 'text', at)
          .run();
    if (deterministicId && typeof res.meta?.changes === 'number' && res.meta.changes === 0) {
      inserted = false;
    }
  } catch {
    // Non-fatal in minimal test envs without chat_messages table.
  }

  if (!inserted) return null;

  await broadcastUserChatEvent(env, userId, {
    type: 'chat.upsert',
    messages: [{ id, role: 'assistant', text: cleaned, source: 'text', ...(meta ? { meta } : {}), at }],
  });
  const pushFallback =
    files.length > 0
      ? `Sent ${files[0]!.title}`
      : links.length > 0
        ? `Sent ${links[0]!.title}`
        : 'Sent you an image';
  const pushUrgency = opts?.urgency === 'urgent' || opts?.urgency === 'critical' ? 'critical' : 'timely';
  await sendPush(env, userId, { text: cleaned || pushFallback, urgency: pushUrgency });
  return { id, at };
}

/** Broadcasts a task state change so Web & Desktop task lists and inline cards refresh instantly. */
export async function broadcastTaskUpdated(
  env: Env,
  userId: string,
  payload: {
    taskId: string;
    status: string;
    pauseMessage?: string | null;
    pauseKind?: string | null;
    pauseInputRequestId?: string | null;
  },
): Promise<void> {
  await broadcastUserChatEvent(env, userId, {
    type: 'task.updated',
    ...payload,
  });
}

/** Broadcasts a secure input request create/update so Web & Desktop chat/task cards update immediately. */
export async function broadcastInputRequestUpdated(
  env: Env,
  userId: string,
  request: InputRequestView,
): Promise<void> {
  await broadcastUserChatEvent(env, userId, {
    type: 'input.updated',
    request,
  });
}

/**
 * Persists an inline MCP connection request card into `chat_messages` and broadcasts `chat.upsert`
 * so Web and Desktop chat windows show the card immediately as a single message.
 */
export async function postMcpConnectCard(
  env: Env,
  userId: string,
  request: McpConnectRequestView,
): Promise<void> {
  const meta = { mcpRequest: request };
  try {
    await ensureChatMessagesTable(env.DB);
    await env.DB.prepare(
      'insert or replace into chat_messages (id, user_id, role, text, source, error, meta_json, created_at) values (?, ?, ?, ?, ?, null, ?, ?)',
    )
      .bind(request.id, userId, 'assistant', '', 'text', JSON.stringify(meta), request.createdAt)
      .run();
  } catch {
    // Non-fatal in minimal test envs without chat_messages table.
  }

  await broadcastUserChatEvent(env, userId, {
    type: 'chat.upsert',
    messages: [
      {
        id: request.id,
        role: 'assistant',
        text: '',
        source: 'text',
        meta,
        at: request.createdAt,
      },
    ],
  });
}
