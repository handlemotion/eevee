/** Shared conversation model defaults and reply sentinels for Eevee's edge chat & proactive engines. */

export const DEFAULT_EDGE_CHAT_MODEL = 'gemini-helium';
export const DEFAULT_EDGE_THINKING_LEVEL = 'medium' as const;
export const FALLBACK_EDGE_CHAT_MODEL = 'gemini-3.5-flash-lite';

export const NO_REPLY_SENTINEL = '[NO_REPLY]';

/** Returns true ONLY when the model explicitly returned the [NO_REPLY] sentinel (never for empty output). */
export function isNoReplySentinel(text: string): boolean {
  const cleaned = text.trim();
  return /^\[?NO_REPLY\]?$/i.test(cleaned);
}
