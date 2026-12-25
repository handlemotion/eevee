/** Shared conversation model defaults and reply sentinels for Eevee's edge chat & proactive engines. */

/** Primary reasoning/chat brain ($1.50/$7.50 per 1M). */
export const DEFAULT_EDGE_CHAT_MODEL = 'gemini-helium';
export const DEFAULT_EDGE_THINKING_LEVEL = 'medium' as const;
/** Fast agentic model for search grounding, proactive verification, and completion summaries ($0.75/$3.75 per 1M). */
export const FAST_AGENT_MODEL = 'gemini-3.8-flash';
/** Ultra-cheap utility model for background JSON extraction (memory consolidation, task titles) ($0.30/$2.50 per 1M). */
export const LIGHT_UTILITY_MODEL = 'gemini-3.5-flash-lite';
/** Zero-output-token calibrated decision model for yes/no & rubric gates ($0.10/1M input). */
export const DECISION_MODEL = 'gemini-decision-2';
export const FALLBACK_EDGE_CHAT_MODEL = 'gemini-3.8-flash';

export const NO_REPLY_SENTINEL = '[NO_REPLY]';

/** Returns true ONLY when the model explicitly returned the [NO_REPLY] sentinel (never for empty output). */
export function isNoReplySentinel(text: string): boolean {
  const cleaned = text.trim();
  return /^\[?NO_REPLY\]?$/i.test(cleaned);
}
