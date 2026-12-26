import { collectThread, MESSAGE_GAP, SESSION_GAP_MS, type ReplyTo } from '@eevee/shared';
import type { AssistantEntry, ChatEntry, UserEntry } from './chat-timeline';

export type ThreadMessageEntry = UserEntry | AssistantEntry;

export interface ReplyThreadRow {
  entry: ThreadMessageEntry;
  showDivider: boolean;
  marginTop: number;
}

/**
 * Builds the focused reply thread's rows (root + replies) with chronological dividers and sender
 * gaps, then reverses them so an `inverted` FlatList opens anchored cleanly at the latest reply.
 */
export function buildReplyThreadRows(entries: readonly ChatEntry[], root: ReplyTo): ReplyThreadRow[] {
  const chatMessages = entries.filter(
    (e): e is ThreadMessageEntry => e.kind === 'user' || e.kind === 'assistant',
  );
  const { root: foundRoot, replies } = collectThread(chatMessages, root.id);
  const rootEntry: ThreadMessageEntry =
    foundRoot ??
    (root.role === 'user'
      ? { id: root.id, kind: 'user', text: root.text, at: replies[0]?.at ?? Date.now() }
      : { id: root.id, kind: 'assistant', text: root.text, at: replies[0]?.at ?? Date.now() });
  const chronological = [rootEntry, ...replies];

  return chronological
    .map((entry, index) => {
      const prev = chronological[index - 1];
      const showDivider = prev !== undefined && entry.at - prev.at >= SESSION_GAP_MS;
      const isRun = !showDivider && prev !== undefined && prev.kind === entry.kind;
      const marginTop =
        index === 0 || showDivider ? 0 : isRun ? MESSAGE_GAP.sameSender : MESSAGE_GAP.newSender;
      return { entry, showDivider, marginTop };
    })
    .reverse();
}
