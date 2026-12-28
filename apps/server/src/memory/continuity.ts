/**
 * Short-term cross-channel working memory between Voice Calls and Web/Desktop Chat.
 *
 * Solves the "I just talked about X on a call, then typed about it in chat (or vice versa)" gap:
 * - Persists voice call turns synchronously on `/v1/memory/ingest` (zero wait for LLM consolidation).
 * - Injects recent voice turns into text chat.
 * - Injects recent text chat + previous voice call turns into new voice calls.
 */

import type { SessionTranscriptTurn } from './types.js';

const MAX_STORED_TURNS_PER_USER = 60;
const RETENTION_MS = 48 * 60 * 60 * 1000;
const DEFAULT_VOICE_CONTEXT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CHAT_CONTEXT_WINDOW_MS = 6 * 60 * 60 * 1000;
const MAX_TURN_CHARS = 320;
const MAX_BLOCK_CHARS = 1800;

const ensuredDbs = new WeakSet<D1Database>();

export async function ensureRecentVoiceTurnsTable(db: D1Database): Promise<void> {
  if (ensuredDbs.has(db)) return;
  await db
    .prepare(
      `create table if not exists recent_voice_turns (
        id text primary key,
        user_id text not null,
        session_id text not null,
        role text not null,
        text text not null,
        created_at integer not null
      )`,
    )
    .run();
  await db
    .prepare(
      'create index if not exists idx_recent_voice_turns_user_created on recent_voice_turns (user_id, created_at desc)',
    )
    .run();
  ensuredDbs.add(db);
}

export function formatRelativeAge(atMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.round((nowMs - atMs) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.round(diffHr / 24);
  return `${diffDays}d ago`;
}

/**
 * Persists a voice call's turns immediately so subsequent chat messages or follow-up
 * voice calls have instant verbatim awareness of what was just discussed.
 */
export async function recordVoiceSessionTurns(
  db: D1Database,
  userId: string,
  sessionId: string,
  turns: SessionTranscriptTurn[],
  nowMs = Date.now(),
): Promise<number> {
  const cleaned = turns
    .filter(
      (t): t is SessionTranscriptTurn =>
        (t.source === 'user' || t.source === 'model') && typeof t.text === 'string' && t.text.trim() !== '',
    )
    .slice(-24);

  if (cleaned.length === 0) return 0;

  await ensureRecentVoiceTurnsTable(db);
  const sid = sessionId.trim() || `voice-${nowMs}`;

  // Preserve chronological order even when individual turn timestamps are omitted.
  const baseTs = nowMs - cleaned.length * 1000;
  const insertStmts: D1PreparedStatement[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const turn = cleaned[i]!;
    const ts = typeof turn.at === 'number' && Number.isFinite(turn.at) ? turn.at : baseTs + i * 1000;
    const text = turn.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TURN_CHARS);
    if (!text) continue;
    insertStmts.push(
      db
        .prepare(
          'insert into recent_voice_turns (id, user_id, session_id, role, text, created_at) values (?, ?, ?, ?, ?, ?)',
        )
        .bind(crypto.randomUUID(), userId, sid, turn.source, text, ts),
    );
  }

  if (insertStmts.length > 0) {
    if (typeof db.batch === 'function') {
      await db.batch(insertStmts);
    } else {
      for (const stmt of insertStmts) {
        await stmt.run();
      }
    }
  }

  // Prune old turns (>48h) and cap total stored turns per user.
  await db
    .prepare('delete from recent_voice_turns where user_id = ? and created_at < ?')
    .bind(userId, nowMs - RETENTION_MS)
    .run()
    .catch(() => {});

  await db
    .prepare(
      `delete from recent_voice_turns
       where user_id = ? and id not in (
         select id from recent_voice_turns where user_id = ? order by created_at desc limit ?
       )`,
    )
    .bind(userId, userId, MAX_STORED_TURNS_PER_USER)
    .run()
    .catch(() => {});

  return cleaned.length;
}

interface ContinuityTurn {
  channel: 'voice' | 'chat';
  role: 'user' | 'model';
  text: string;
  createdAt: number;
}

/**
 * Builds a compact, chronologically ordered cross-channel continuity block:
 * - For `chat`: injects recent voice call turns so chat immediately knows what was just spoken.
 * - For `voice`: injects recent web/desktop chat + previous voice call turns so calls know what was typed or discussed earlier.
 */
export async function buildCrossChannelContinuityContext(
  db: D1Database,
  userId: string,
  opts: {
    currentChannel: 'chat' | 'voice';
    maxTurns?: number;
    maxAgeMs?: number;
    nowMs?: number;
  },
): Promise<string> {
  const nowMs = opts.nowMs ?? Date.now();
  const defaultWindowMs =
    opts.currentChannel === 'chat' ? DEFAULT_CHAT_CONTEXT_WINDOW_MS : DEFAULT_VOICE_CONTEXT_WINDOW_MS;
  const defaultMaxTurns = opts.currentChannel === 'chat' ? 8 : 12;
  const cutoff = nowMs - (opts.maxAgeMs ?? defaultWindowMs);
  const maxTurns = Math.min(Math.max(opts.maxTurns ?? defaultMaxTurns, 2), 24);
  const collected: ContinuityTurn[] = [];

  // Always load recent voice call turns (helpful for chat and follow-up voice calls).
  try {
    await ensureRecentVoiceTurnsTable(db);
    const voiceRows = await db
      .prepare(
        'select role, text, created_at as createdAt from recent_voice_turns where user_id = ? and created_at >= ? order by created_at desc limit ?',
      )
      .bind(userId, cutoff, maxTurns)
      .all<{ role: string; text: string; createdAt: number }>();

    for (const r of voiceRows.results ?? []) {
      const text = (r.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      collected.push({
        channel: 'voice',
        role: r.role === 'model' ? 'model' : 'user',
        text: text.slice(0, MAX_TURN_CHARS),
        createdAt: r.createdAt,
      });
    }
  } catch {
    // Non-fatal
  }

  // For voice calls, also load recent text chat turns from `chat_messages`.
  if (opts.currentChannel === 'voice') {
    try {
      const chatRows = await db
        .prepare(
          "select role, text, created_at as createdAt from chat_messages where user_id = ? and created_at >= ? and role in ('user', 'assistant', 'model') and (error is null or error = '' or error = 0) order by created_at desc limit ?",
        )
        .bind(userId, cutoff, maxTurns)
        .all<{ role: string; text: string; createdAt: number }>();

      for (const r of chatRows.results ?? []) {
        const text = (r.text ?? '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        collected.push({
          channel: 'chat',
          role: r.role === 'model' || r.role === 'assistant' ? 'model' : 'user',
          text: text.slice(0, MAX_TURN_CHARS),
          createdAt: r.createdAt,
        });
      }
    } catch {
      // `chat_messages` may not exist yet on a fresh DB.
    }
  }

  if (collected.length === 0) return '';

  // Keep the most recent N turns overall, then present them oldest -> newest.
  collected.sort((a, b) => b.createdAt - a.createdAt);
  const recent = collected.slice(0, maxTurns).reverse();

  const lines: string[] = [];
  let totalChars = 0;
  for (const t of recent) {
    const speaker = t.role === 'user' ? 'User' : 'Eevee';
    const tag = t.channel === 'voice' ? 'voice' : 'chat';
    const age = formatRelativeAge(t.createdAt, nowMs);
    const line = `- [${tag}, ${age}] ${speaker}: ${t.text}`;
    if (totalChars + line.length > MAX_BLOCK_CHARS) break;
    lines.push(line);
    totalChars += line.length + 1;
  }

  if (lines.length === 0) return '';

  const header =
    opts.currentChannel === 'chat'
      ? 'Recent voice call transcript (the user may refer to this directly — continue seamlessly without saying "from our voice call transcript"):'
      : 'Recent conversation across chat and voice calls (continue seamlessly as one continuous conversation without asking the user to repeat themselves):';

  return `<recent_cross_channel>\n${header}\n${lines.join('\n')}\n</recent_cross_channel>`;
}
