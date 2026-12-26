/**
 * Voice-call -> Web/Desktop chat delivery (`send_chat_message` live tool).
 *
 * Lets the user tell Eevee during a live voice call ("send it to me through chat",
 * "drop that link in chat", "mándamelo por el chat") and posts a live assistant bubble
 * into Web & Desktop chat via `postEeveeChatMessage` (persisted to D1 + broadcast via
 * WebSocket `chat.upsert`).
 *
 * By default, the message is composed by chat Eevee (`runUnifiedChatTurn`) so it obeys
 * the exact same persona, formatting, plain-text, and tool rules as web chat.
 * Set `verbatim: true` for instant (<100ms) direct copy-paste delivery (still sanitized
 * with `stripChatMarkdown`), and fall back gracefully to sanitized direct delivery if
 * chat composition is unavailable or fails.
 */

import { stripChatMarkdown, type UserLocation } from '@eevee/shared';
import { runUnifiedChatTurn, type UnifiedChatInputMessage } from '../chat/agent.js';
import { parseStoredLocation } from '../context/ambient.js';
import type { Env } from '../env.js';
import { userChatGptAccessToken } from '../openai/chatgpt-auth.js';
import { normalizeAccountSettings, parseSettingsJson } from '../settings.js';
import { postEeveeChatMessage } from '../tasks/notify.js';
import { resolveOpenAiApiKey, resolveVoiceKey } from './interactions.js';

const DEFAULT_SOFT_TIMEOUT_MS = 3_500;
const RECENT_CHAT_HISTORY_LIMIT = 8;

export interface SendChatFromVoiceOptions {
  env: Env;
  userId: string;
  input: Record<string, unknown>;
  callId?: string;
  sessionId?: string;
  location?: UserLocation | null;
  serverOrigin?: string;
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * When `waitUntil` is supplied, wait up to this many ms for chat Eevee to finish before
   * returning `status: "sending"` so the live voice call never stalls while `waitUntil`
   * completes delivery in the background.
   */
  softTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Optional dependency injection for unit tests. */
  runChatTurnImpl?: typeof runUnifiedChatTurn;
  postMessageImpl?: typeof postEeveeChatMessage;
}

export interface SendChatFromVoiceResult {
  ok: boolean;
  delivered?: boolean;
  status?: 'sent' | 'sending';
  mode?: 'chat_eevee' | 'direct' | 'direct_fallback';
  messageId?: string;
  preview?: string;
  startedTasksCount?: number;
  inputRequestsCount?: number;
  note?: string;
  error?: string;
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function formatChatFallback(raw: string): string {
  return stripChatMarkdown(raw, { preserveLinks: true })
    .replace(/\s*[—–]\s*/g, ', ')
    .trim();
}

async function loadRecentChatHistory(db: D1Database, userId: string): Promise<UnifiedChatInputMessage[]> {
  try {
    const rows = await db
      .prepare(
        `select role, text
         from chat_messages
         where user_id = ?
           and role in ('user', 'assistant', 'model')
           and (error is null or error = '')
         order by created_at desc, id desc
         limit ?`,
      )
      .bind(userId, RECENT_CHAT_HISTORY_LIMIT)
      .all<{ role: string; text: string }>();

    const out: UnifiedChatInputMessage[] = [];
    for (const row of (rows.results ?? []).slice().reverse()) {
      const text = typeof row.text === 'string' ? row.text.trim() : '';
      if (!text) continue;
      out.push({
        role: row.role === 'assistant' || row.role === 'model' ? 'model' : 'user',
        text,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function buildVoiceToChatHandoffPrompt(content: string, context?: string): string {
  const lines = [
    'The user is on a live voice call with you right now and asked you to send this to them in chat.',
    'Write the exact chat message to send them right now following all your normal chat rules (casual, warm, direct, plain text only, no markdown bold/italics/headings/em-dashes; keep URLs clean and clickable; keep it short 1 to 3 lines unless the requested content naturally needs a short plain-text list or draft; never mention "voice call handoff" or internal tools).',
    'If the user asked for a link, address, detail, or fact that is missing below and you can look it up quickly with your tools, look it up first and include the real answer.',
    '',
    'What to send:',
    content,
  ];
  if (context) {
    lines.push('', 'Call context:', context);
  }
  return lines.join('\n');
}

export async function executeSendChatFromVoice(
  opts: SendChatFromVoiceOptions,
): Promise<SendChatFromVoiceResult> {
  const { env, userId, input } = opts;
  const rawContent =
    readTrimmedString(input.content) ||
    readTrimmedString(input.message) ||
    readTrimmedString(input.text);

  if (!rawContent) {
    return {
      ok: false,
      error: 'content is required to send a chat message.',
    };
  }

  const context = readTrimmedString(input.context);
  const verbatim = input.verbatim === true;
  const postMessage = opts.postMessageImpl ?? postEeveeChatMessage;
  const runChatTurn = opts.runChatTurnImpl ?? runUnifiedChatTurn;
  const deterministicId =
    typeof opts.callId === 'string' && opts.callId.trim() ? `voice-chat:${opts.callId.trim().slice(0, 96)}` : undefined;

  if (verbatim) {
    const cleaned = stripChatMarkdown(rawContent, { preserveLinks: true }).trim();
    if (!cleaned) {
      return {
        ok: false,
        error: 'content is empty after formatting.',
      };
    }
    const posted = await postMessage(env, userId, cleaned, deterministicId ? { id: deterministicId } : undefined);
    return {
      ok: true,
      delivered: true,
      status: 'sent',
      mode: 'direct',
      ...(posted ? { messageId: posted.id } : deterministicId ? { messageId: deterministicId } : {}),
      preview: cleaned.slice(0, 240),
      note: 'Sent to chat. Confirm briefly in 2-5 words (e.g. "Sent it to chat.").',
    };
  }

  const runDelivery = async (): Promise<SendChatFromVoiceResult> => {
    const [settingsRow, chatgptOAuthToken, openAiApiKey, resolvedGeminiKey, recentHistory] =
      await Promise.all([
        env.DB.prepare('select settings_json from user_settings where user_id = ?')
          .bind(userId)
          .first<{ settings_json: string }>()
          .catch(() => null),
        userChatGptAccessToken(env, userId).catch(() => undefined),
        resolveOpenAiApiKey(env, userId).catch(() => undefined),
        resolveVoiceKey(env, userId).catch(() => undefined),
        loadRecentChatHistory(env.DB, userId),
      ]);

    const parsedSettings = parseSettingsJson(settingsRow?.settings_json);
    const accountSettings = normalizeAccountSettings(parsedSettings);
    const chatgptAccessToken =
      accountSettings.chatEngine === 'chatgpt'
        ? chatgptOAuthToken || openAiApiKey
        : chatgptOAuthToken || (!resolvedGeminiKey ? openAiApiKey : undefined);
    const useChatGpt =
      Boolean(chatgptAccessToken) &&
      (accountSettings.chatEngine === 'chatgpt' || accountSettings.chatEngine === 'auto');
    const apiKey = useChatGpt
      ? undefined
      : accountSettings.chatEngine === 'chatgpt'
        ? undefined
        : resolvedGeminiKey;

    const resolvedLocation =
      opts.location ?? parseStoredLocation(parsedSettings.lastLocation);

    // If no chat model provider is configured (or when running without credentials),
    // gracefully deliver a chat-rule-sanitized bubble rather than failing the user's request.
    if (!useChatGpt && !apiKey) {
      const fallbackText = formatChatFallback(rawContent);
      const posted = await postMessage(env, userId, fallbackText, deterministicId ? { id: deterministicId } : undefined);
      return {
        ok: true,
        delivered: true,
        status: 'sent',
        mode: 'direct_fallback',
        ...(posted ? { messageId: posted.id } : deterministicId ? { messageId: deterministicId } : {}),
        preview: fallbackText.slice(0, 240),
        note: 'Sent to chat. Confirm briefly in 2-5 words (e.g. "Sent it to chat.").',
      };
    }

    const handoffMessage: UnifiedChatInputMessage = {
      role: 'user',
      text: buildVoiceToChatHandoffPrompt(rawContent, context || undefined),
    };

    try {
      const result = await runChatTurn({
        env,
        userId,
        ...(apiKey ? { apiKey } : {}),
        ...(useChatGpt && chatgptAccessToken ? { chatgptAccessToken } : {}),
        ...(accountSettings.chatgptModel ? { chatgptModel: accountSettings.chatgptModel } : {}),
        messages: [...recentHistory, handoffMessage],
        mode: 'fast',
        ...(resolvedLocation ? { location: resolvedLocation } : {}),
        sessionId: opts.sessionId || 'voice-to-chat',
        ...(opts.serverOrigin ? { serverOrigin: opts.serverOrigin } : {}),
        ...(opts.waitUntil ? { waitUntil: opts.waitUntil } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });

      const replyMessages = result.ok
        ? (result.messages && result.messages.length > 0
            ? result.messages.map((m) => stripChatMarkdown(m.text, { preserveLinks: true }).trim()).filter(Boolean)
            : [stripChatMarkdown(result.reply ?? '', { preserveLinks: true }).trim()].filter(Boolean))
        : [];
      const replyLinks = result.ok && Array.isArray(result.links) ? result.links : [];

      if (replyMessages.length > 0 || replyLinks.length > 0) {
        const toPost = replyMessages.length > 0 ? replyMessages : [''];
        let firstPosted: { id: string; at: number } | null = null;
        for (let i = 0; i < toPost.length; i += 1) {
          const isLast = i === toPost.length - 1;
          const msgId = deterministicId ? (i === 0 ? deterministicId : `${deterministicId}:${i + 1}`) : undefined;
          const posted = await postMessage(env, userId, toPost[i]!, {
            ...(msgId ? { id: msgId } : {}),
            ...(isLast && replyLinks.length > 0 ? { links: replyLinks } : {}),
          });
          if (i === 0) firstPosted = posted;
        }
        const preview = replyMessages.join(' ') || replyLinks[0]?.title || '';
        return {
          ok: true,
          delivered: true,
          status: 'sent',
          mode: 'chat_eevee',
          ...(firstPosted ? { messageId: firstPosted.id } : deterministicId ? { messageId: deterministicId } : {}),
          preview: preview.slice(0, 240),
          ...(result.startedTasks.length > 0 ? { startedTasksCount: result.startedTasks.length } : {}),
          ...(result.inputRequests.length > 0 ? { inputRequestsCount: result.inputRequests.length } : {}),
          note: 'Sent through chat Eevee. Confirm briefly in 2-5 words (e.g. "Sent it to chat.").',
        };
      }

      // A task shows itself in the chat, so Eevee may have nothing to add in words.
      if (result.ok && result.startedTasks.length > 0) {
        return {
          ok: true,
          delivered: true,
          status: 'sent',
          mode: 'chat_eevee',
          startedTasksCount: result.startedTasks.length,
          note: 'Started, and it shows in chat. Confirm briefly in 2-5 words.',
        };
      }

      if (result.ok && result.inputRequests.length > 0) {
        return {
          ok: true,
          delivered: true,
          status: 'sent',
          mode: 'chat_eevee',
          inputRequestsCount: result.inputRequests.length,
          note: 'Sent a secure input card in chat. Tell the user briefly to check chat.',
        };
      }
    } catch {
      // Fall through to sanitized direct delivery so the user always gets the message in chat.
    }

    const fallbackText = formatChatFallback(rawContent);
    const posted = await postMessage(env, userId, fallbackText, deterministicId ? { id: deterministicId } : undefined);
    return {
      ok: true,
      delivered: true,
      status: 'sent',
      mode: 'direct_fallback',
      ...(posted ? { messageId: posted.id } : deterministicId ? { messageId: deterministicId } : {}),
      preview: fallbackText.slice(0, 240),
      note: 'Sent to chat. Confirm briefly in 2-5 words (e.g. "Sent it to chat.").',
    };
  };

  const deliveryPromise = runDelivery();
  opts.waitUntil?.(deliveryPromise);

  const softTimeoutMs = opts.softTimeoutMs ?? DEFAULT_SOFT_TIMEOUT_MS;
  if (opts.waitUntil && Number.isFinite(softTimeoutMs) && softTimeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<SendChatFromVoiceResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          ok: true,
          delivered: false,
          status: 'sending',
          mode: 'chat_eevee',
          note: 'Sending it through chat now (it will pop into chat in a second). Confirm briefly in 2-5 words (e.g. "Sending it to chat now.").',
        });
      }, softTimeoutMs);
    });
    try {
      return await Promise.race([deliveryPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return await deliveryPromise;
}
