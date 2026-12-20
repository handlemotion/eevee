/**
 * Eevee's iMessage text identity persona and prompt builders.
 *
 * Shares core persona/style rules and time formatting with voice Eevee via
 * `@granola/shared`, adapted for short 1-on-1 iMessage texts.
 */

import { EEVEE_TEXT_SYSTEM_INSTRUCTION, formatCurrentTimeContext } from '@granola/shared';

export { EEVEE_TEXT_SYSTEM_INSTRUCTION, formatCurrentTimeContext };

export interface ChatTurnPromptInput {
  userText: string;
  mediaUrls?: string[];
  memoryContext?: string;
  activeTasksSummary?: string;
  timeContext?: string;
  isColdWake?: boolean;
}

export function buildChatTurnPrompt(input: ChatTurnPromptInput): string {
  const sections: string[] = [EEVEE_TEXT_SYSTEM_INSTRUCTION];

  if (input.timeContext?.trim()) {
    sections.push(input.timeContext.trim());
  }
  if (input.memoryContext?.trim()) {
    sections.push(`Relevant memory:\n${input.memoryContext.trim()}`);
  }
  if (input.activeTasksSummary?.trim()) {
    sections.push(`Currently running background tasks:\n${input.activeTasksSummary.trim()}`);
  }
  if (input.mediaUrls && input.mediaUrls.length > 0) {
    sections.push(`Attached media URLs:\n${input.mediaUrls.join('\n')}`);
  }

  sections.push(`Incoming iMessage from user:\n${input.userText.trim()}`);
  return sections.join('\n\n');
}

/** Formats a completed background task into a concise 1–2 line iMessage update. */
export function formatTaskCompletionText(input: {
  description: string;
  status: 'completed' | 'failed';
  stdout?: string;
  error?: string | null;
}): string {
  const shortDesc = input.description.trim().replace(/\s+/g, ' ').slice(0, 72);
  if (input.status === 'failed') {
    const reason = (input.error ?? 'unknown error').trim().slice(0, 140);
    return `task failed (${shortDesc}): ${reason}`;
  }
  const cleanOut = (input.stdout ?? '').trim();
  if (!cleanOut) {
    return `done: ${shortDesc}`;
  }
  // Take the last concise lines of output, capped for SMS/iMessage readability.
  const lines = cleanOut
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const tail = lines.slice(-4).join('\n').slice(0, 360);
  return tail.length < cleanOut.length ? `done (${shortDesc}):\n${tail}` : tail;
}
