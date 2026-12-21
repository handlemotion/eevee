/** Shared conversation timing and model defaults (API-key text agent + fallback). */

export const COALESCE_MS = 800; // 800ms inbound burst coalescing
export const DEFAULT_CHAT_MODEL = 'gemini-helium-medium';
export const DEFAULT_EDGE_CHAT_MODEL = 'gemini-helium';
export const DEFAULT_EDGE_THINKING_LEVEL = 'medium' as const;
export const FALLBACK_EDGE_CHAT_MODEL = 'gemini-3.5-flash-lite';
