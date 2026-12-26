/** Shared conversation model defaults and reply sentinels for Eevee's edge chat & proactive engines. */

/** Primary reasoning/chat brain ($1.50/$7.50 per 1M). */
export const DEFAULT_EDGE_CHAT_MODEL = 'gemini-helium';
export const DEFAULT_EDGE_THINKING_LEVEL = 'medium' as const;
/** Fast agentic model ($0.75/$3.75 per 1M until its price doubles, see `standardAgentModel`). */
export const FAST_AGENT_MODEL = 'gemini-3.8-flash';
/** When 3.8 Flash starts to cost the same as Helium ($1.50/$7.50), with cached input at twice Helium's price. */
export const FAST_AGENT_PRICE_CHANGE_AT = Date.UTC(2027, 0, 1);
/** Everyday agent work: 3.8 Flash while it is cheaper, then Helium, which is smarter for the same price. */
export function standardAgentModel(now = Date.now()): string {
  return now < FAST_AGENT_PRICE_CHANGE_AT ? FAST_AGENT_MODEL : DEFAULT_EDGE_CHAT_MODEL;
}
/** Lightest generative model: simple chat turns, triage, titles and memory extraction ($0.30/$2.50 per 1M). */
export const LIGHT_UTILITY_MODEL = 'gemini-3.5-flash-lite';
/** Zero-output-token calibrated decision model for yes/no & rubric gates ($0.10/1M input). */
export const DECISION_MODEL = 'gemini-decision-2';
export const FALLBACK_EDGE_CHAT_MODEL = 'gemini-3.8-flash';

/**
 * Gemini 4 bills new implicit cache writes at 1.25x input from January 12, 2027.
 * One-shot calls with no reusable prefix pass `cacheControl: { mode: 'OFF' }` to
 * stay at 1.0x input while still reading any already-warm prefix.
 */
export const CACHE_CONTROL_OFF = { mode: 'OFF' as const };
export function isGemini4Model(model: string): boolean {
  return model.trim().toLowerCase().includes('helium');
}

export const NO_REPLY_SENTINEL = '[NO_REPLY]';

/** Returns true ONLY when the model explicitly returned the [NO_REPLY] sentinel (never for empty output). */
export function isNoReplySentinel(text: string): boolean {
  const cleaned = text.trim();
  return /^\[?NO_REPLY\]?$/i.test(cleaned);
}
