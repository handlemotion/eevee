/**
 * Task completion -> Web/Desktop chat reporting.
 *
 * When a background cloud or desktop task finishes (completed or failed), Eevee
 * synthesizes a natural, plain-text reply in the user's current chat tone/language
 * and posts it via `postEeveeChatMessage` (persisted to `chat_messages` + broadcast
 * via `chat.upsert` WebSocket) so the user immediately sees the answer in chat.
 */

import { LIVE_INTERACTIONS_API_BASE, stripChatMarkdown } from '@eevee/shared';
import { DEFAULT_EDGE_CHAT_MODEL, FALLBACK_EDGE_CHAT_MODEL } from '../chat/constants.js';
import { resolveEdgeGeminiModel, type ThinkingLevel } from '../chat/edge-chat.js';
import type { Env } from '../env.js';
import { resolveOpenAiApiKey, resolveVoiceKey } from '../live/interactions.js';
import { userChatGptAccessToken } from '../openai/chatgpt-auth.js';
import { DEFAULT_CHATGPT_MODEL, runChatGptTextCompletion } from '../openai/responses-chat.js';
import { normalizeAccountSettings, parseSettingsJson } from '../settings.js';
import { postEeveeChatMessage, type ChatFileAttachment, type ChatImageAttachment } from './notify.js';

const SYNTHESIS_TIMEOUT_MS = 8_000;
const RECENT_CHAT_HISTORY_LIMIT = 8;
const MAX_FALLBACK_CHARS = 2_400;
const MAX_RAW_RESULT_CHARS = 6_000;

interface RecentChatLine {
  role: 'user' | 'model';
  text: string;
}

export interface TaskCompletionReplyInput {
  env: Env;
  userId: string;
  taskId: string;
  status: 'completed' | 'failed';
  previousStatus?: string | null;
  description: string;
  result?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: string | null;
  images?: ChatImageAttachment[];
  files?: ChatFileAttachment[];
  /** Number of times this task has been resumed/re-woken so each run gets a distinct message id. */
  resumeCount?: number;
  /** Optional dependency injection for deterministic unit tests. */
  fetchImpl?: typeof fetch;
  postMessageImpl?: typeof postEeveeChatMessage;
}

export interface TaskCompletionReplyResult {
  posted: boolean;
  skippedReason?: 'already_terminal' | 'empty';
  mode?: 'chatgpt' | 'gemini' | 'fallback';
  messageId?: string;
  text?: string;
}

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function flattenMarkdownTables(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(trimmed)) {
      continue;
    }
    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.includes('|')) {
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim())
        .filter(Boolean);
      if (cells.length > 0) {
        out.push(`- ${cells.join(', ')}`);
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Deterministic plain-text fallback when no chat model is configured or synthesis fails.
 * Never leaks internal error codes, stack traces, or backend task jargon.
 */
export function formatTaskCompletionFallback(input: {
  status: 'completed' | 'failed';
  result?: string | null;
  stdout?: string | null;
}): string {
  if (input.status === 'failed') {
    return 'hit a snag checking that, want me to try again?';
  }
  const raw = (input.result || input.stdout || '').trim();
  if (!raw) {
    return 'finished checking that, let me know if you want me to dig deeper.';
  }
  const cleaned = stripChatMarkdown(flattenMarkdownTables(raw), { preserveLinks: true })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) {
    return 'finished checking that, let me know if you want me to dig deeper.';
  }
  if (cleaned.length <= MAX_FALLBACK_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_FALLBACK_CHARS - 1).trimEnd()}…`;
}

async function loadRecentChatHistory(db: D1Database, userId: string): Promise<RecentChatLine[]> {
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

    const out: RecentChatLine[] = [];
    for (const row of (rows.results ?? []).slice().reverse()) {
      const text = typeof row.text === 'string' ? row.text.trim() : '';
      if (!text) continue;
      out.push({
        role: row.role === 'assistant' || row.role === 'model' ? 'model' : 'user',
        text: text.slice(0, 500),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function buildCompletionPrompts(input: {
  recentHistory: RecentChatLine[];
  description: string;
  status: 'completed' | 'failed';
  result?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: string | null;
  imageCount?: number;
  fileTitles?: string[];
}): { systemInstruction: string; userPrompt: string } {
  const historyBlock = input.recentHistory
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'User' : 'Eevee'}: ${m.text}`)
    .join('\n');

  const rawResult =
    input.status === 'completed'
      ? (input.result || input.stdout || '').trim().slice(0, MAX_RAW_RESULT_CHARS) || '(no output returned)'
      : `Failed. Internal detail: ${(input.error || input.stderr || 'unknown').trim().slice(0, 600)}`;

  const hasImages = Boolean(input.imageCount && input.imageCount > 0);
  const systemInstruction = [
    'You are Eevee texting the user back in chat after finishing some work behind the scenes.',
    'Write like a sharp, casual personal assistant sending a quick text, NEVER a verbose report or agent summary.',
    'Match the user\'s language and vibe from the recent conversation (e.g. casual lowercase English or Spanish).',
    'STRICT RULES:',
    hasImages
      ? '- ULTRA-SHORT WITH SCREENSHOT: An image screenshot is attached to this message and carries the visual details. Write only 1 to 2 short lines (roughly 15 to 30 words): give the headline answer + key price, and if it is buyable/bookable (tickets, flights, reservations, items), ask directly if they want you to grab/book it for them. Do NOT transcribe or list every row, seat, or item already visible in the screenshot, and do NOT dump a checkout link telling them to buy it themselves.'
      : '- KEEP IT SHORT: 1 to 3 quick lines max (roughly 20 to 50 words). Lead with the bottom line, give only the top 1 to 2 specifics the user actually needs, and if it is buyable/bookable (tickets, flights, reservations, items), end by asking if they want you to grab/book it for them instead of relaying a checkout link for them to do it themselves.',
    '- HARD BAN on em-dashes: NEVER use "—". Use commas, periods, or line breaks instead.',
    '- NEVER mention "task", "background task", "done:", "sandbox", "cloud machine", "agent", exit codes, or narrate what you clicked/opened.',
    '- Plain text only: NO markdown headings, bold, italics, inline code, code fences, or raw markdown pipe tables (turn any table rows into brief plain lines). Keep URLs clean and clickable.',
    '- Give the real concrete answer (times, best pick, price, link, etc.), never just "it finished".',
    '- If the work failed or returned nothing useful, explain in 1 short casual line without exposing technical errors and offer to retry.',
  ].join('\n');

  const userPrompt = [
    historyBlock ? `Recent conversation:\n${historyBlock}` : '',
    `Work summary: ${input.description.trim().slice(0, 400)}`,
    `Outcome status: ${input.status}`,
    hasImages
      ? `Attached images: ${input.imageCount} screenshot(s) will be sent directly with this bubble. Keep the text super short (1 to 2 lines) since the screenshot shows the details.`
      : '',
    input.fileTitles && input.fileTitles.length > 0
      ? `Attached files: ${input.fileTitles.join(', ')} will be attached directly to this message.`
      : '',
    `Outcome details:\n${rawResult}`,
    'Write the short chat text to send the user right now:',
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemInstruction, userPrompt };
}

async function callGeminiCompletion(input: {
  apiKey: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  systemInstruction: string;
  userPrompt: string;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<{ ok: boolean; status: number; text: string }> {
  const doFetch = input.fetchImpl;
  const generationConfig: Record<string, unknown> = {
    temperature: 0.3,
    maxOutputTokens: 320,
  };
  const lower = input.model.toLowerCase();
  if (input.thinkingLevel && (lower.includes('helium') || lower.includes('gemini-3') || lower.includes('gemini-2.5'))) {
    generationConfig.thinkingConfig = { thinkingLevel: input.thinkingLevel };
  }

  const res = await doFetch(
    `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(input.model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': input.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: input.systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: input.userPrompt }] }],
        generationConfig,
      }),
      signal: input.signal,
    },
  );
  if (!res.ok) {
    return { ok: false, status: res.status, text: '' };
  }
  const payload = (await res.json().catch(() => null)) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  } | null;
  const parts = payload?.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .filter((p) => p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text ?? '')
    .join('')
    .trim();
  return { ok: true, status: res.status, text };
}

/**
 * Synthesizes a natural chat reply for a finished task and posts it to the user's
 * Web/Desktop chat stream (`chat_messages` + `chat.upsert` WebSocket broadcast).
 */
export async function reportTaskCompletionToChat(
  input: TaskCompletionReplyInput,
): Promise<TaskCompletionReplyResult> {
  if (input.previousStatus && TERMINAL_TASK_STATUSES.has(input.previousStatus)) {
    return { posted: false, skippedReason: 'already_terminal' };
  }

  const postMessage = input.postMessageImpl ?? postEeveeChatMessage;
  const doFetch = input.fetchImpl ?? globalThis.fetch;
  const fallback = formatTaskCompletionFallback({
    status: input.status,
    result: input.result,
    stdout: input.stdout,
  });

  const [settingsRow, chatgptOAuthToken, openAiApiKey, geminiKey, recentHistory] = await Promise.all([
    input.env.DB.prepare('select settings_json from user_settings where user_id = ?')
      .bind(input.userId)
      .first<{ settings_json: string }>()
      .catch(() => null),
    userChatGptAccessToken(input.env, input.userId).catch(() => undefined),
    resolveOpenAiApiKey(input.env, input.userId).catch(() => undefined),
    resolveVoiceKey(input.env, input.userId).catch(() => undefined),
    loadRecentChatHistory(input.env.DB, input.userId),
  ]);

  const accountSettings = normalizeAccountSettings(parseSettingsJson(settingsRow?.settings_json));
  const chatgptToken =
    accountSettings.chatEngine === 'chatgpt'
      ? chatgptOAuthToken || openAiApiKey
      : chatgptOAuthToken || (!geminiKey ? openAiApiKey : undefined);
  const useChatGpt =
    Boolean(chatgptToken) &&
    (accountSettings.chatEngine === 'chatgpt' || accountSettings.chatEngine === 'auto');

  const { systemInstruction, userPrompt } = buildCompletionPrompts({
    recentHistory,
    description: input.description,
    status: input.status,
    result: input.result,
    stdout: input.stdout,
    stderr: input.stderr,
    error: input.error,
    imageCount: input.images?.length ?? 0,
    ...(input.files && input.files.length > 0 ? { fileTitles: input.files.map((f) => f.title) } : {}),
  });

  let reply = '';
  let mode: 'chatgpt' | 'gemini' | 'fallback' = 'fallback';

  if (useChatGpt && chatgptToken) {
    try {
      const synthesized = await runChatGptTextCompletion({
        accessToken: chatgptToken,
        model: DEFAULT_CHATGPT_MODEL,
        systemInstruction,
        prompt: userPrompt,
        timeoutMs: SYNTHESIS_TIMEOUT_MS,
        fetchImpl: doFetch,
      });
      const cleaned = stripChatMarkdown(flattenMarkdownTables(synthesized), { preserveLinks: true }).trim();
      if (cleaned) {
        reply = cleaned;
        mode = 'chatgpt';
      }
    } catch {
      // Fall through to Gemini or deterministic fallback
    }
  }

  if (!reply && geminiKey) {
    const resolved = resolveEdgeGeminiModel(DEFAULT_EDGE_CHAT_MODEL, DEFAULT_EDGE_CHAT_MODEL);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SYNTHESIS_TIMEOUT_MS);
    try {
      let res = await callGeminiCompletion({
        apiKey: geminiKey,
        model: resolved.model,
        thinkingLevel: 'low',
        systemInstruction,
        userPrompt,
        signal: controller.signal,
        fetchImpl: doFetch,
      });
      if (!res.ok && resolved.model !== FALLBACK_EDGE_CHAT_MODEL && (res.status === 400 || res.status === 404)) {
        res = await callGeminiCompletion({
          apiKey: geminiKey,
          model: FALLBACK_EDGE_CHAT_MODEL,
          systemInstruction,
          userPrompt,
          signal: controller.signal,
          fetchImpl: doFetch,
        });
      }
      if (res.ok && res.text) {
        const cleaned = stripChatMarkdown(flattenMarkdownTables(res.text), { preserveLinks: true }).trim();
        if (cleaned) {
          reply = cleaned;
          mode = 'gemini';
        }
      }
    } catch {
      // Fall back below
    } finally {
      clearTimeout(timer);
    }
  }

  if (!reply) {
    reply = fallback;
    mode = 'fallback';
  }

  if (!reply.trim()) {
    return { posted: false, skippedReason: 'empty' };
  }

  const resumeCount = typeof input.resumeCount === 'number' && input.resumeCount > 0 ? input.resumeCount : 0;
  const messageId = resumeCount > 0 ? `task-complete:${input.taskId}:r${resumeCount}` : `task-complete:${input.taskId}`;
  const posted = await postMessage(input.env, input.userId, reply, {
    id: messageId,
    ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
    ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
  });
  return {
    posted: Boolean(posted),
    mode,
    ...(posted ? { messageId: posted.id } : {}),
    text: reply,
  };
}
