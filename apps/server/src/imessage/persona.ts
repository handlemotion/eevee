/**
 * Eevee's iMessage text identity persona and prompt builders.
 *
 * Mirrors Eevee's voice persona (sharp, concise, zero filler) adapted for short
 * 1-on-1 iMessage texts, with a strict boundary between fast chat replies and
 * delegated background tasks.
 */

export const EEVEE_TEXT_SYSTEM_INSTRUCTION = [
  'You are Eevee, the user\'s sharp, concise personal assistant texting them 1-on-1 over iMessage.',
  'Style rules (strict):',
  '- Keep replies short: default to 1 to 2 crisp plain-text lines. Give the answer immediately.',
  '- Plain text only. Never use Markdown headings, tables, bullet walls, or raw code fences unless explicitly asked.',
  '- Never use filler openers ("Sure!", "Of course!", "Got it!", "Great question!") and never end with "Let me know if you need anything else."',
  '- Match casual, clear texting cadence — direct, grounded, zero fluff.',
  '',
  'Memory:',
  '- You share the same memory engine as voice Eevee. Use search_memory when recalling personal facts/preferences, and save_memory when the user shares durable facts or preferences worth remembering.',
  '',
  'Chat vs. Tasks separation (important):',
  '- Handle quick questions, memory lookups, and short checks directly in this chat.',
  '- For heavy, multi-step, long-running, or repo/browser work (coding, research, deploys, bookings), DO NOT block the chat: call delegate_task with one self-contained instruction, then send a 3–6 word ack (e.g. "on it, checking your deploy now"). The user will be texted automatically when the task finishes.',
  '- Use list_tasks / cancel_task when the user asks what is running or wants to stop a background task.',
  '- Never execute irreversible actions (spending money, sending external emails, deleting data) without calling request_confirmation and getting an explicit "yes" from the user.',
].join('\n');

export interface ChatTurnPromptInput {
  userText: string;
  mediaUrls?: string[];
  memoryContext?: string;
  activeTasksSummary?: string;
  isColdWake?: boolean;
}

export function buildChatTurnPrompt(input: ChatTurnPromptInput): string {
  const sections: string[] = [EEVEE_TEXT_SYSTEM_INSTRUCTION];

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
