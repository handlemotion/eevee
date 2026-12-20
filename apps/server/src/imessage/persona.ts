/**
 * Eevee's iMessage text identity persona and prompt builders.
 *
 * Shares core persona/style rules and time formatting with voice Eevee via
 * `@eevee/shared`, adapted for short 1-on-1 iMessage texts.
 */

import { EEVEE_TEXT_SYSTEM_INSTRUCTION, formatCurrentTimeContext } from '@eevee/shared';

export { EEVEE_TEXT_SYSTEM_INSTRUCTION, formatCurrentTimeContext };

export const NO_REPLY_SENTINEL = '[NO_REPLY]';

/** Returns true ONLY when the model explicitly returned the [NO_REPLY] sentinel (never for empty output). */
export function isNoReplySentinel(text: string): boolean {
  const cleaned = text.trim();
  return /^\[?NO_REPLY\]?$/i.test(cleaned);
}

export const EMPTY_REPLY_FALLBACK = "didn't get a reply back on that one — try asking again.";

export interface ResolveBridgeReplyInput {
  ok: boolean;
  reply?: string;
  error?: string | null;
  reactedForTurn: boolean;
}

export interface ResolvedBridgeReply {
  replyText: string;
  suppressed: boolean;
  fallbackReason: 'empty_output' | 'unreacted_no_reply' | 'error' | null;
}

/**
 * Resolves the outbound iMessage text for a completed bridge turn.
 *
 * Guarantees Eevee never silently ghosts the user:
 * - `[NO_REPLY]` suppresses a text bubble ONLY when a tapback reaction was actually sent for this turn.
 * - Empty stdout (even with `ok: true`) or an un-reacted `[NO_REPLY]` falls back to a concise retry nudge.
 */
export function resolveBridgeReply(input: ResolveBridgeReplyInput): ResolvedBridgeReply {
  const rawReply = (input.reply ?? '').trim();
  const sentinel = isNoReplySentinel(rawReply);

  if (input.ok && sentinel && input.reactedForTurn) {
    return { replyText: '', suppressed: true, fallbackReason: null };
  }
  if (input.ok && sentinel && !input.reactedForTurn) {
    return { replyText: EMPTY_REPLY_FALLBACK, suppressed: false, fallbackReason: 'unreacted_no_reply' };
  }
  if (rawReply && !sentinel) {
    return { replyText: rawReply, suppressed: false, fallbackReason: null };
  }
  if (!input.ok) {
    const errText = (input.error ?? '').trim();
    if (!errText || errText === 'empty response from agy') {
      return { replyText: EMPTY_REPLY_FALLBACK, suppressed: false, fallbackReason: 'empty_output' };
    }
    return {
      replyText: `hit an error: ${errText.slice(0, 140)}`,
      suppressed: false,
      fallbackReason: 'error',
    };
  }
  return { replyText: EMPTY_REPLY_FALLBACK, suppressed: false, fallbackReason: 'empty_output' };
}

export interface ChatTurnPromptInput {
  userText: string;
  messageId?: string;
  mediaUrls?: string[];
  memoryContext?: string;
  activeTasksSummary?: string;
  recentHistory?: Array<{ role: 'user' | 'model'; text: string }>;
  timeContext?: string;
  ambientContext?: string;
  isColdWake?: boolean;
}

export function buildChatTurnPrompt(input: ChatTurnPromptInput): string {
  const sections: string[] = [EEVEE_TEXT_SYSTEM_INSTRUCTION];

  if (input.timeContext?.trim()) {
    sections.push(input.timeContext.trim());
  }
  if (input.ambientContext?.trim()) {
    sections.push(input.ambientContext.trim());
  }
  if (input.memoryContext?.trim()) {
    sections.push(`Relevant memory:\n${input.memoryContext.trim()}`);
  }
  if (input.activeTasksSummary?.trim()) {
    sections.push(`Internal in-progress work (hidden from user — never mention tasks or IDs):\n${input.activeTasksSummary.trim()}`);
  }
  if (input.recentHistory && input.recentHistory.length > 0) {
    const formattedHistory = input.recentHistory
      .slice(-16)
      .map((m) => `${m.role === 'user' ? 'User' : 'Eevee'}: ${m.text.trim()}`)
      .filter((line) => !line.endsWith(': '))
      .join('\n');
    if (formattedHistory) {
      sections.push(`Recent conversation:\n${formattedHistory}`);
    }
  }
  if (input.mediaUrls && input.mediaUrls.length > 0) {
    sections.push(`Attached media URLs:\n${input.mediaUrls.join('\n')}`);
  }

  const msgHeader = input.messageId?.trim()
    ? `Incoming iMessage from user (messageId: ${input.messageId.trim()}):`
    : 'Incoming iMessage from user:';
  sections.push(`${msgHeader}\n${input.userText.trim()}`);
  return sections.join('\n\n');
}

/**
 * Formats a completed background work result as a clean, natural iMessage without
 * ever leaking internal task labels, descriptions, or error/exit codes.
 */
export function formatTaskCompletionText(input: {
  description: string;
  status: 'completed' | 'failed';
  stdout?: string;
  error?: string | null;
}): string {
  if (input.status === 'failed') {
    return "couldn't finish that — want me to try again?";
  }
  const cleanOut = (input.stdout ?? '').trim();
  if (!cleanOut) {
    return "couldn't pull anything back on that — want me to check another way?";
  }
  if (cleanOut.length <= 1_200) {
    return cleanOut;
  }
  return `${cleanOut.slice(0, 1_199).trimEnd()}…`;
}
