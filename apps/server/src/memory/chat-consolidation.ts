/**
 * Debounced background memory consolidation for Chat, plus
 * open-loops formatting for the morning ambient pulse.
 *
 * Pure and runtime-agnostic (no `cloudflare:workers` imports) so it can run
 * in Workers, Durable Objects, and Node unit tests cleanly.
 */

import { MemoryEngine } from './engine.js';
import { runGeminiDecision } from '../proactive/decision-model.js';
import { syncUserWorldStakes } from '../world/stakes.js';
import type { MemoryItem, SessionTranscriptTurn } from './types.js';

export const DEFAULT_CHAT_CONSOLIDATION_MIN_TURNS = 6;
export const DEFAULT_CHAT_CONSOLIDATION_MIN_INTERVAL_MS = 10 * 60_000;
const MEMORY_DECISION_THRESHOLD = 0.3;

export interface ChatConsolidationOptions {
  db: D1Database;
  userId: string;
  channel: 'chat';
  turns: SessionTranscriptTurn[];
  apiKey?: string;
  openaiApiKey?: string;
  chatgptAccessToken?: string;
  chatgptModel?: string;
  model?: string;
  minTurns?: number;
  minIntervalMs?: number;
  nowMs?: number;
  /** Override whether canonical Decision 2 memory gating runs (defaults to true in production). */
  enableDecisionGate?: boolean;
  /** Override whether embeddings are generated for consolidated items (defaults to true in production). */
  enableEmbeddings?: boolean;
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
 * Runs a debounced, non-fatal background memory consolidation pass for chat
 * turns once enough turns have accumulated and the cooldown window
 * since `profile.lastConsolidatedAt` has elapsed.
 */
export async function maybeConsolidateChatTurns(
  opts: ChatConsolidationOptions,
): Promise<ChatConsolidationResult> {
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const minTurns = opts.minTurns ?? DEFAULT_CHAT_CONSOLIDATION_MIN_TURNS;
    const minIntervalMs = opts.minIntervalMs ?? DEFAULT_CHAT_CONSOLIDATION_MIN_INTERVAL_MS;
    const apiKey = opts.apiKey?.trim() || undefined;
    const openaiApiKey = opts.openaiApiKey?.trim() || undefined;
    const chatgptAccessToken = opts.chatgptAccessToken?.trim() || undefined;
    const useEmbeddings = (opts.enableEmbeddings ?? opts.fetchImpl === undefined) && Boolean(apiKey || openaiApiKey);
    const memoryEngine = new MemoryEngine(opts.db, opts.userId, {
      now: () => nowMs,
      ...(useEmbeddings
        ? {
            embeddings: {
              ...(apiKey ? { geminiApiKey: apiKey } : {}),
              ...(openaiApiKey ? { openaiApiKey } : {}),
              ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
            },
          }
        : {}),
    });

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

    // Delta-only selection: when turns carry timestamps and we have consolidated before,
    // only evaluate turns newer than `lastConsolidatedAt` (plus up to 2 preceding turns for context)
    // so we never repeatedly re-consolidate old chat history.
    let turnsForConsolidation = validTurns;
    const hasTimestamps = validTurns.some((t) => typeof t.at === 'number' && Number.isFinite(t.at));
    if (hasTimestamps && profile.lastConsolidatedAt !== null) {
      const firstNewIdx = validTurns.findIndex(
        (t) => typeof t.at === 'number' && Number.isFinite(t.at) && t.at > profile.lastConsolidatedAt!,
      );
      if (firstNewIdx === -1) {
        return { ran: false, reason: 'too_few_turns' };
      }
      const newTurns = validTurns.slice(firstNewIdx);
      const newUserChars = newTurns
        .filter((t) => t.source === 'user')
        .reduce((sum, t) => sum + t.text.trim().length, 0);
      if (newTurns.length < 2 || newUserChars < 12) {
        return { ran: false, reason: 'too_few_turns' };
      }
      const contextStart = Math.max(0, firstNewIdx - 2);
      turnsForConsolidation = validTurns.slice(contextStart);
    }

    if (!apiKey && !openaiApiKey && !chatgptAccessToken) {
      return { ran: false, reason: 'no_provider' };
    }

    // Canonical Decision 2 gate ($0.10/1M input, $0 output): skip generative memory extraction
    // when the recent turns are purely transient chatter with no durable personal facts/preferences.
    if (apiKey && !chatgptAccessToken && (opts.enableDecisionGate ?? opts.fetchImpl === undefined)) {
      const snippet = turnsForConsolidation
        .slice(-16)
        .map((t) => `${t.source === 'model' ? 'Assistant' : 'User'}: ${t.text.slice(0, 300)}`)
        .join('\n')
        .slice(0, 3_000);
      const gate = await runGeminiDecision({
        apiKey,
        inputText: snippet,
        feature: 'memory_gate',
        userId: opts.userId,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        timeoutMs: 4_000,
        questions: {
          has_durable_memory: {
            type: 'noul',
            instructions:
              'Does this conversation reveal any new durable personal fact, preference, habit, relationship, contact info, or ongoing multi-day project/thread worth remembering long-term?',
            criteria: {
              true_description:
                'User states a personal preference, life detail, contact/relationship, recurring habit, or important ongoing plan.',
              false_description:
                'Pure small talk, one-off factual lookups, weather/timer checks, transient tool outputs, or acknowledgements with no lasting personal info.',
            },
          },
        },
      }).catch(() => null);
      const prob = gate?.answers.has_durable_memory?.noul;
      if (typeof prob === 'number' && Number.isFinite(prob) && prob < MEMORY_DECISION_THRESHOLD) {
        await memoryEngine.updateProfile({ lastConsolidatedAt: nowMs });
        return { ran: false, reason: 'skipped' };
      }
    }

    const res = await memoryEngine.ingestSession({
      turns: turnsForConsolidation,
      channel: 'chat',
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
    } else {
      // Refresh typed user world stakes whenever memory actually changed.
      await syncUserWorldStakes(opts.db, opts.userId, { force: true, nowMs }).catch(() => {});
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
