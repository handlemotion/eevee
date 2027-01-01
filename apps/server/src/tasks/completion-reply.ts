/**
 * Task completion -> Web/Desktop chat reporting.
 *
 * When a background cloud or desktop task finishes (completed or failed), Eevee
 * synthesizes a natural, plain-text reply in the user's current chat tone/language
 * and posts it via `postEeveeChatMessage` (persisted to `chat_messages` + broadcast
 * via `chat.upsert` WebSocket) so the user immediately sees the answer in chat.
 */

import {
  dropCannedLines,
  EEVEE_CHARACTER,
  EEVEE_TEXTING_RULES,
  isMarkdownFile,
  LIVE_INTERACTIONS_API_BASE,
  stripChatMarkdown,
} from '@eevee/shared';
import { CACHE_CONTROL_OFF, isGemini4Model, LIGHT_UTILITY_MODEL, standardAgentModel } from '../chat/constants.js';
import { extractGeminiUsage, logLlmUsage, type GeminiUsageMetadata } from '../telemetry/llm-usage.js';
import { resolveEdgeGeminiModel, type ThinkingLevel } from '../chat/edge-chat.js';
import { resolveChatLinkAttachments, type LinkAttachmentInput } from '../chat/link-preview.js';
import type { Env } from '../env.js';
import { resolveOpenAiApiKey, resolveVoiceKey } from '../live/interactions.js';
import { userChatGptAccessToken } from '../openai/chatgpt-auth.js';
import { DEFAULT_CHATGPT_MODEL, runChatGptTextCompletion, runOpenAiLunaCompletion } from '../openai/responses-chat.js';
import {
  runGeminiDecision,
  type DecisionInputPart,
  type DecisionQuestionSpec,
} from '../proactive/decision-model.js';
import { normalizeAccountSettings, parseSettingsJson } from '../settings.js';
import {
  confirmTaskPayment,
  failTaskPayment,
  getUnsettledPayment,
  markPaymentUnconfirmed,
} from '../inputs/store.js';
import { broadcastInputRequestUpdated, postEeveeChatMessage, type ChatFileAttachment, type ChatImageAttachment } from './notify.js';

const SYNTHESIS_TIMEOUT_MS = 8_000;
/** Room for the model's thinking, which counts against the limit too. The prompt keeps the message itself short. */
const MAX_REPLY_TOKENS = 2_048;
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
  /** What the work saved. Eevee picks which of these to send. */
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

/** Sent per kind when no model was there to choose. */
const MAX_DEFAULT_ATTACHMENTS = 4;

/** Reads and removes the `SEND:` line. `picks` is null when Eevee gave none; numbers are 1-based. */
export function parseAttachmentChoice(raw: string): { text: string; picks: number[] | null } {
  const line = /^[ \t]*SEND:(.*)$/im.exec(raw);
  if (!line) return { text: raw.trim(), picks: null };
  return {
    text: raw.replace(line[0], '').trim(),
    picks: [...line[1]!.matchAll(/\d+/g)].map((m) => Number(m[0])),
  };
}

/** Reads and removes any `LINK:` / `LINKS:` directive lines (`LINK: https://... | Optional title`). */
export function parseLinkDirectives(raw: string): { text: string; links: LinkAttachmentInput[] } {
  const links: LinkAttachmentInput[] = [];
  const keptLines: string[] = [];
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const match = /^[ \t]*LINKS?:[ \t]*(.+)$/i.exec(line);
    if (!match) {
      keptLines.push(line);
      continue;
    }
    const body = match[1]!.trim();
    if (/^none$/i.test(body)) continue;
    for (const part of body.split(/\s*,\s*(?=https?:\/\/)/i)) {
      const [rawUrl, ...rest] = part.split('|');
      const url = rawUrl?.trim() ?? '';
      if (!/^https?:\/\/\S+$/i.test(url)) continue;
      const title = rest[0]?.trim();
      const description = rest[1]?.trim();
      links.push({
        url,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
      });
    }
  }
  return { text: keptLines.join('\n').trim(), links };
}

export type PaymentOutcome = 'paid' | 'failed' | 'unknown';

/** Reads and removes the `PAYMENT:` line, which says how an approved charge ended. */
export function parsePaymentOutcome(raw: string): { text: string; outcome: PaymentOutcome } {
  const line = /^[ \t]*PAYMENT:[ \t]*(\w*).*$/im.exec(raw);
  if (!line) return { text: raw, outcome: 'unknown' };
  const word = line[1]!.toLowerCase();
  return {
    text: raw.replace(line[0], '').trim(),
    outcome: word === 'paid' || word === 'failed' ? word : 'unknown',
  };
}

/** Moves the payment card off "Paying…" when the work ended without reporting how the charge went. */
async function settlePayment(
  env: Env,
  userId: string,
  taskId: string,
  requestId: string,
  outcome: PaymentOutcome,
): Promise<void> {
  const request =
    outcome === 'paid'
      ? (await confirmTaskPayment(env, userId, taskId, { requestId })).request
      : outcome === 'failed'
        ? (await failTaskPayment(env, userId, taskId, { requestId, reason: 'Did not go through' })).request
        : await markPaymentUnconfirmed(env, userId, taskId, requestId);
  if (request) await broadcastInputRequestUpdated(env, userId, request);
}

function parseDataUrlForDecision(url: string | undefined): { mimeType: string; data: string } | null {
  if (!url) return null;
  const m = /^data:(image\/(?:jpeg|png|webp|heic|heif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(url.trim());
  if (!m?.[1] || !m?.[2]) return null;
  const clean = m[2].replace(/\s+/g, '');
  if (!clean || clean.length > 1_200_000) return null;
  return { mimeType: m[1].toLowerCase(), data: clean };
}

/**
 * Single-pass multimodal `gemini-decision-2` verifier (~120ms, $0 output) for task completion:
 * inspects actual screenshot bytes (when inline data URLs are present) + outcome text to filter
 * out blank/loading/login screenshots, drop unrequested `.md` writeups, and confirm payment state.
 */
async function verifyCompletionWithDecision(input: {
  apiKey: string;
  userId: string;
  description: string;
  status: 'completed' | 'failed';
  rawResult: string;
  images: ChatImageAttachment[];
  files: ChatFileAttachment[];
  payment: { merchant: string; amount: string } | null;
  fetchImpl: typeof fetch;
}): Promise<{ picks: number[] | null; paymentOutcome: PaymentOutcome | null } | null> {
  const totalAttachments = input.images.length + input.files.length;
  if (totalAttachments === 0 && !input.payment) return null;

  const questions: Record<string, DecisionQuestionSpec> = {};
  const inputParts: DecisionInputPart[] = [
    {
      type: 'text',
      text: [
        `User task: ${input.description.trim().slice(0, 400)}`,
        `Task status: ${input.status}`,
        `Outcome details:\n${input.rawResult.slice(0, 4_000)}`,
      ].join('\n\n'),
    },
  ];

  const maxItems = Math.min(totalAttachments, 10);
  for (let i = 0; i < maxItems; i++) {
    const num = i + 1;
    if (i < input.images.length) {
      const img = input.images[i]!;
      const label = img.title ?? `Image ${num}`;
      inputParts.push({ type: 'text', text: `Candidate attachment #${num} (image): ${label}` });
      const inline = parseDataUrlForDecision(img.url);
      if (inline) {
        inputParts.push({ type: 'image', data: inline.data, mime_type: inline.mimeType });
      }
      questions[`send_${num}`] = {
        type: 'noul',
        instructions: `Should candidate image #${num} ("${label.slice(0, 100)}") be sent to the user in chat?`,
        criteria: {
          true_description:
            'Clearly shows the answer, seat map, chart, confirmation, receipt, or visual deliverable the user needs.',
          false_description:
            'Blank page, loading spinner, cookie banner, login wall, duplicate screenshot, or unhelpful debug capture.',
        },
      };
    } else {
      const file = input.files[i - input.images.length]!;
      const label = file.title;
      inputParts.push({ type: 'text', text: `Candidate attachment #${num} (file): ${label} (${file.mimeType ?? 'file'})` });
      questions[`send_${num}`] = {
        type: 'noul',
        instructions: `Should candidate file #${num} ("${label.slice(0, 100)}") be sent to the user in chat?`,
        criteria: {
          true_description:
            'A real deliverable the user asked for or needs: ticket PDF, receipt, boarding pass, exported spreadsheet/archive, or an explicitly requested document.',
          false_description:
            'An unrequested .md summary/report/notes file, working scratch file, or duplicate.',
        },
      };
    }
  }

  if (input.payment) {
    questions.payment_outcome = {
      type: 'choice',
      instructions: `The user approved paying ${input.payment.amount} at ${input.payment.merchant}. What does the outcome say happened to that charge?`,
      criteria: {
        paid: 'The merchant or bank explicitly confirmed the payment/order went through.',
        failed: 'The payment was declined, failed, cancelled, or never submitted.',
        unknown: 'The outcome does not clearly confirm whether the charge succeeded or failed.',
      },
    };
  }

  const res = await runGeminiDecision({
    apiKey: input.apiKey,
    inputParts,
    questions,
    feature: 'task_decision',
    userId: input.userId,
    timeoutMs: 2_500,
    fetchImpl: input.fetchImpl,
  }).catch(() => null);
  if (!res) return null;

  let picks: number[] | null = null;
  if (maxItems > 0) {
    const decidedPicks: number[] = [];
    let sawAny = false;
    for (let i = 1; i <= maxItems; i++) {
      const prob = res.answers[`send_${i}`]?.noul;
      if (typeof prob === 'number' && Number.isFinite(prob)) {
        sawAny = true;
        if (prob >= 0.55) decidedPicks.push(i);
      }
    }
    if (sawAny) picks = decidedPicks;
  }

  let paymentOutcome: PaymentOutcome | null = null;
  if (input.payment) {
    const choice = res.answers.payment_outcome?.choice;
    if (choice === 'paid' || choice === 'failed' || choice === 'unknown') {
      paymentOutcome = choice;
    }
  }

  return { picks, paymentOutcome };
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
    return 'done with that one, nothing much to report';
  }
  const cleaned = stripChatMarkdown(flattenMarkdownTables(raw), { preserveLinks: true })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) {
    return 'done with that one, nothing much to report';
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
  images: ChatImageAttachment[];
  files: ChatFileAttachment[];
  payment: { merchant: string; amount: string } | null;
}): { systemInstruction: string; userPrompt: string } {
  const historyBlock = input.recentHistory
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'User' : 'Eevee'}: ${m.text}`)
    .join('\n');

  const rawResult =
    input.status === 'completed'
      ? (input.result || input.stdout || '').trim().slice(0, MAX_RAW_RESULT_CHARS) || '(no output returned)'
      : `Failed. Internal detail: ${(input.error || input.stderr || 'unknown').trim().slice(0, 600)}`;

  const hasImages = input.images.length > 0;
  const available = [
    ...input.images.map((a) => `${a.title ?? 'Screenshot'} (image)`),
    ...input.files.map((a) => `${a.title} (file)`),
  ].map((label, i) => `${i + 1}. ${label}`);
  const systemInstruction = [
    'You are Eevee texting the user back in chat after finishing some work behind the scenes.',
    EEVEE_CHARACTER,
    EEVEE_TEXTING_RULES,
    'This is a quick text with the result, NEVER a verbose report or agent summary.',
    'Match the user\'s language and vibe from the recent conversation (e.g. casual lowercase English or Spanish). Never switch languages just because the webpage, email, document, or task output was in another language.',
    'STRICT RULES:',
    hasImages
      ? '- ULTRA-SHORT WITH SCREENSHOT: When you send a screenshot it carries the visual details. Write only 1 to 2 short lines (at most 25 words): give the headline answer + key price, and if it is buyable/bookable (tickets, flights, reservations, items), ask directly if they want you to grab/book it for them. Do NOT transcribe or list every row, seat, or item already visible in the screenshot, and do NOT dump a checkout link telling them to buy it themselves.'
      : '- KEEP IT SHORT: 1 to 2 quick lines, at most 30 words. Lead with the bottom line, give only the top 1 to 2 specifics the user actually needs, and if it is buyable/bookable (tickets, flights, reservations, items), end by asking if they want you to grab/book it for them instead of relaying a checkout link for them to do it themselves.',
    '- HARD BAN on em-dashes: NEVER use "—". Use commas, periods, or line breaks instead.',
    '- NEVER mention "task", "background task", "done:", "sandbox", "cloud machine", "agent", exit codes, or narrate what you clicked/opened.',
    '- Plain text only: NO markdown headings, bold, italics, inline code, code fences, or raw markdown pipe tables (turn any table rows into brief plain lines).',
    '- LINKS AS ATTACHMENTS: when sharing real product, page, reference, or Google Maps location URLs from the outcome (including specific places or addresses you recommend), do NOT paste URLs inline in the message text. Instead put one line per URL right before the text formatted as "LINK: https://... | Short title | Optional brief note" (for a location: "LINK: https://www.google.com/maps/search/?api=1&query=... | Place Name | Street address", up to 6 links). Those lines are removed and rendered as rich preview cards underneath your message.',
    '- No side notes: leave out receipt, folio and authorization numbers, processing-time caveats, and anything a card, file or earlier message already shows. Example: "paid, $134 for the overdue water bill. want me to pay the current one too ($131)?"',
    '- Give the real concrete answer (times, best pick, price, link, etc.), never just "it finished".',
    '- If the work failed or returned nothing useful, explain in 1 short casual line without exposing technical errors and offer to retry.',
    ...(available.length > 0
      ? [
          '- ATTACHMENTS: you decide what is worth sending. Your FIRST line must be exactly "SEND: " followed by the numbers from the available list separated by commas, or "SEND: none". It is removed before the user sees the message. The text goes on the next line.',
          '- Send what the user asked for or will need: tickets, receipts, confirmations, a requested document, the one screenshot that shows the answer. Skip working files, near-duplicates, and login, loading or blank screens. Never say you attached something you did not list.',
          '- NEVER send a write-up: skip every .md file, report, summary, notes, comparison or list of links, however detailed the outcome is. Nobody wants to read a document in a chat. Say the bottom line in your text and put the pages worth opening in LINK lines. The only exception is when the user asked for a document in the conversation above.',
        ]
      : []),
    ...(input.payment
      ? [
          `- PAYMENT: the user approved ${input.payment.amount} at ${input.payment.merchant}. Put one more line of its own right before the text: "PAYMENT: paid" only if the outcome says the merchant or bank confirmed that charge, "PAYMENT: failed" only if it says the charge was declined or never made, otherwise "PAYMENT: unknown". It is removed before the user sees the message.`,
        ]
      : []),
  ].join('\n');

  const userPrompt = [
    historyBlock ? `Recent conversation:\n${historyBlock}` : '',
    `Work summary: ${input.description.trim().slice(0, 400)}`,
    `Outcome status: ${input.status}`,
    available.length > 0 ? `Available to send:\n${available.join('\n')}` : '',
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
    maxOutputTokens: MAX_REPLY_TOKENS,
  };
  const lower = input.model.toLowerCase();
  if (input.thinkingLevel && (lower.includes('helium') || lower.includes('gemini-3') || lower.includes('gemini-2.5'))) {
    generationConfig.thinkingConfig = { thinkingLevel: input.thinkingLevel };
  }

  const startedAt = Date.now();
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
        ...(isGemini4Model(input.model) ? { cacheControl: CACHE_CONTROL_OFF } : {}),
      }),
      signal: input.signal,
    },
  );
  if (!res.ok) {
    return { ok: false, status: res.status, text: '' };
  }
  const payload = (await res.json().catch(() => null)) as {
    candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    usageMetadata?: GeminiUsageMetadata;
  } | null;
  if (payload?.usageMetadata) {
    logLlmUsage({
      feature: 'task_completion',
      model: input.model,
      usage: extractGeminiUsage(payload.usageMetadata, input.model),
      latencyMs: Date.now() - startedAt,
    });
  }
  // A reply that hit the limit stops mid-sentence: never send it, let the caller fall back.
  if (payload?.candidates?.[0]?.finishReason === 'MAX_TOKENS') return { ok: true, status: res.status, text: '' };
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

  const payment = await getUnsettledPayment(input.env, input.userId, input.taskId).catch(() => null);
  let paymentOutcome: PaymentOutcome = 'unknown';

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
  const useChatGpt =
    Boolean(chatgptOAuthToken) &&
    (accountSettings.chatEngine === 'chatgpt' || accountSettings.chatEngine === 'auto');

  const images = input.images ?? [];
  const files = input.files ?? [];
  const rawResultForCheck =
    input.status === 'completed'
      ? (input.result || input.stdout || '').trim().slice(0, MAX_RAW_RESULT_CHARS) || '(no output returned)'
      : `Failed. Internal detail: ${(input.error || input.stderr || 'unknown').trim().slice(0, 600)}`;

  // Run multimodal `gemini-decision-2` verification in parallel with chat reply synthesis when
  // Gemini is configured and there are attachments or an unsettled payment to judge accurately.
  const decisionVerifyPromise =
    geminiKey && (images.length > 0 || files.length > 0 || payment)
      ? verifyCompletionWithDecision({
          apiKey: geminiKey,
          userId: input.userId,
          description: input.description,
          status: input.status,
          rawResult: rawResultForCheck,
          images,
          files,
          payment,
          fetchImpl: doFetch,
        })
      : Promise.resolve(null);

  let choice: { picks: number[] | null } = { picks: null };
  let parsedLinks: LinkAttachmentInput[] = [];
  /** The text to send, once Eevee's pick of attachments is taken out of it. */
  const readReply = (raw: string) => {
    const paid = parsePaymentOutcome(raw);
    const { text: withoutSend, ...picked } = parseAttachmentChoice(paid.text);
    const { text: withoutLinks, links: directiveLinks } = parseLinkDirectives(withoutSend);
    const cleaned = dropCannedLines(stripChatMarkdown(flattenMarkdownTables(withoutLinks), { preserveLinks: true })).trim();
    if (cleaned || directiveLinks.length > 0) {
      choice = picked;
      parsedLinks = directiveLinks;
      paymentOutcome = paid.outcome;
    }
    return cleaned;
  };

  const { systemInstruction, userPrompt } = buildCompletionPrompts({
    recentHistory,
    description: input.description,
    status: input.status,
    result: input.result,
    stdout: input.stdout,
    stderr: input.stderr,
    error: input.error,
    images,
    files,
    payment,
  });

  let reply = '';
  let mode: 'chatgpt' | 'gemini' | 'fallback' = 'fallback';

  if (useChatGpt && chatgptOAuthToken) {
    try {
      const synthesized = await runChatGptTextCompletion({
        accessToken: chatgptOAuthToken,
        model: DEFAULT_CHATGPT_MODEL,
        systemInstruction,
        prompt: userPrompt,
        timeoutMs: SYNTHESIS_TIMEOUT_MS,
        fetchImpl: doFetch,
      });
      const cleaned = readReply(synthesized);
      if (cleaned || parsedLinks.length > 0) {
        reply = cleaned;
        mode = 'chatgpt';
      }
    } catch {
      // Fall through to Luna / Gemini or deterministic fallback
    }
  }

  // Prefer hosted OpenAI `gpt-6-luna` ($0.10/$0.50 per 1M) over Gemini Flash-Lite ($0.30/$2.50 per 1M)
  // when an API key is configured and no ChatGPT OAuth session already ran.
  if (!reply && parsedLinks.length === 0 && openAiApiKey) {
    const lunaText = await runOpenAiLunaCompletion({
      apiKey: openAiApiKey,
      systemInstruction,
      prompt: userPrompt,
      maxOutputTokens: MAX_REPLY_TOKENS,
      feature: 'task_completion',
      userId: input.userId,
      timeoutMs: SYNTHESIS_TIMEOUT_MS,
      fetchImpl: doFetch,
    });
    if (lunaText) {
      const cleaned = readReply(lunaText);
      if (cleaned || parsedLinks.length > 0) {
        reply = cleaned;
        mode = 'chatgpt';
      }
    }
  }

  if (!reply && parsedLinks.length === 0 && geminiKey) {
    const fallbackModel = resolveEdgeGeminiModel(standardAgentModel(), standardAgentModel()).model;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SYNTHESIS_TIMEOUT_MS);
    try {
      let res = await callGeminiCompletion({
        apiKey: geminiKey,
        model: LIGHT_UTILITY_MODEL,
        thinkingLevel: 'minimal',
        systemInstruction,
        userPrompt,
        signal: controller.signal,
        fetchImpl: doFetch,
      });
      if (!res.ok && fallbackModel !== LIGHT_UTILITY_MODEL && (res.status === 400 || res.status === 404)) {
        res = await callGeminiCompletion({
          apiKey: geminiKey,
          model: fallbackModel,
          thinkingLevel: 'low',
          systemInstruction,
          userPrompt,
          signal: controller.signal,
          fetchImpl: doFetch,
        });
      }
      if (res.ok && res.text) {
        const cleaned = readReply(res.text);
        if (cleaned || parsedLinks.length > 0) {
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

  if (!reply && parsedLinks.length === 0) {
    reply = fallback;
    mode = 'fallback';
  }

  const decisionVerify = await decisionVerifyPromise.catch(() => null);
  // Multimodal `gemini-decision-2` actually inspects screenshot pixels & outcome text, so when it
  // succeeds it is authoritative over the blind text-only completion model's `SEND:`/`PAYMENT:` lines.
  if (decisionVerify?.paymentOutcome) {
    paymentOutcome = decisionVerify.paymentOutcome;
  }
  if (decisionVerify?.picks !== null && decisionVerify?.picks !== undefined) {
    choice = { picks: decisionVerify.picks };
  }

  if (payment) {
    await settlePayment(input.env, input.userId, input.taskId, payment.requestId, paymentOutcome).catch(() => {});
  }

  const sendLinks =
    parsedLinks.length > 0
      ? await resolveChatLinkAttachments(parsedLinks, { fetchImpl: doFetch }).catch(() => [])
      : [];

  if (!reply.trim() && sendLinks.length === 0) {
    return { posted: false, skippedReason: 'empty' };
  }

  const { picks } = choice;
  const sendImages = picks ? images.filter((_, i) => picks.includes(i + 1)) : images.slice(0, MAX_DEFAULT_ATTACHMENTS);
  const sendFiles = picks
    ? files.filter((_, i) => picks.includes(images.length + i + 1))
    : files.filter((f) => !isMarkdownFile(f)).slice(0, MAX_DEFAULT_ATTACHMENTS);

  const resumeCount = typeof input.resumeCount === 'number' && input.resumeCount > 0 ? input.resumeCount : 0;
  const messageId = resumeCount > 0 ? `task-complete:${input.taskId}:r${resumeCount}` : `task-complete:${input.taskId}`;
  const posted = await postMessage(input.env, input.userId, reply, {
    id: messageId,
    ...(sendImages.length > 0 ? { images: sendImages } : {}),
    ...(sendFiles.length > 0 ? { files: sendFiles } : {}),
    ...(sendLinks.length > 0 ? { links: sendLinks } : {}),
  });
  return {
    posted: Boolean(posted),
    mode,
    ...(posted ? { messageId: posted.id } : {}),
    text: reply,
  };
}
