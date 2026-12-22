/**
 * Debounced background memory consolidation for Chat & iMessage, plus
 * open-loops formatting for the morning ambient pulse.
 *
 * Pure and runtime-agnostic (no `cloudflare:workers` imports) so it can run
 * in Workers, Durable Objects, and Node unit tests cleanly.
 */

import { MemoryEngine } from './engine.js';
import type { MemoryItem, SessionTranscriptTurn } from './types.js';

export const DEFAULT_CHAT_CONSOLIDATION_MIN_TURNS = 6;
export const DEFAULT_CHAT_CONSOLIDATION_MIN_INTERVAL_MS = 10 * 60_000;

export interface ChatConsolidationOptions {
  db: D1Database;
  userId: string;
  channel: 'chat' | 'imessage';
  turns: SessionTranscriptTurn[];
  apiKey?: string;
  openaiApiKey?: string;
  chatgptAccessToken?: string;
  chatgptModel?: string;
  model?: string;
  minTurns?: number;
  minIntervalMs?: number;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

export type ChatConsolidationResult =
  | {
      ran: false;
      reason: 'disabled' | 'cooldown' | 'too_few_turns' | 'no_provider' | 'skipped' | 'error';
      error?: string;
    }
  | {
      ran: true;
      applied: number;
      profileUpdated: boolean;
    };

/**
 * Runs a debounced, non-fatal background memory consolidation pass for web chat
 * or iMessage turns once enough turns have accumulated and the cooldown window
 * since `profile.lastConsolidatedAt` has elapsed.
 */
export async function maybeConsolidateChatTurns(
  opts: ChatConsolidationOptions,
): Promise<ChatConsolidationResult> {
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const minTurns = opts.minTurns ?? DEFAULT_CHAT_CONSOLIDATION_MIN_TURNS;
    const minIntervalMs = opts.minIntervalMs ?? DEFAULT_CHAT_CONSOLIDATION_MIN_INTERVAL_MS;
    const memoryEngine = new MemoryEngine(opts.db, opts.userId, { now: () => nowMs });

    const profile = await memoryEngine.getProfile();
    if (!profile.enabled) {
      return { ran: false, reason: 'disabled' };
    }

    if (profile.lastConsolidatedAt !== null && nowMs - profile.lastConsolidatedAt < minIntervalMs) {
      return { ran: false, reason: 'cooldown' };
    }

    const validTurns = opts.turns.filter(
      (t): t is SessionTranscriptTurn =>
        (t.source === 'user' || t.source === 'model') && typeof t.text === 'string' && t.text.trim() !== '',
    );
    if (validTurns.length < minTurns) {
      return { ran: false, reason: 'too_few_turns' };
    }

    const apiKey = opts.apiKey?.trim() || undefined;
    const openaiApiKey = opts.openaiApiKey?.trim() || undefined;
    const chatgptAccessToken = opts.chatgptAccessToken?.trim() || undefined;
    if (!apiKey && !openaiApiKey && !chatgptAccessToken) {
      return { ran: false, reason: 'no_provider' };
    }

    const res = await memoryEngine.ingestSession({
      turns: validTurns,
      deviceId: opts.channel,
      ...(apiKey ? { apiKey } : {}),
      ...(openaiApiKey ? { openaiApiKey } : {}),
      ...(chatgptAccessToken ? { chatgptAccessToken } : {}),
      ...(opts.chatgptModel ? { chatgptModel: opts.chatgptModel } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });

    if (res.skipped) {
      return { ran: false, reason: 'skipped' };
    }

    // Ensure cooldown timestamp advances even when the consolidator decided on a NOOP.
    if (res.applied === 0 && !res.profileUpdated) {
      await memoryEngine.updateProfile({ lastConsolidatedAt: nowMs });
    }

    return {
      ran: true,
      applied: res.applied,
      profileUpdated: res.profileUpdated,
    };
  } catch (err) {
    return {
      ran: false,
      reason: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Formats active `thread` memory items into a concise `Open loops:` block for
 * the morning ambient pulse prompt. Returns an empty string when no active
 * `thread` items exist.
 */
export function formatOpenLoopsForPulse(items: MemoryItem[], maxItems = 5): string {
  const cap = Math.max(0, Math.floor(maxItems));
  if (cap === 0 || !Array.isArray(items) || items.length === 0) return '';

  const threads = items
    .filter(
      (item) =>
        item.kind === 'thread' &&
        item.status === 'active' &&
        typeof item.text === 'string' &&
        item.text.trim().length > 0,
    )
    .slice(0, cap);

  if (threads.length === 0) return '';

  const lines = threads.map((item) => `- ${item.text.replace(/\s+/g, ' ').trim()}`);
  return `Open loops:\n${lines.join('\n')}`;
}
