/** The message a reply answers. Its text is kept with the reply, so the quote outlives the original. */
export interface ReplyTo {
  id: string;
  role: 'user' | 'assistant';
  text: string;
}

const MAX_TEXT = 1000;
const MAX_ID = 128;

function withoutMarks(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^#{1,6} +/gm, '');
}

/** What Copy puts on the clipboard: Eevee's message as it reads, without Markdown marks. */
export function messageCopyText(role: ReplyTo['role'], text: string): string {
  if (role === 'user') return text;
  return withoutMarks(text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label: string, url: string) => (label === url ? url : `${label} (${url})`)));
}

/** Quotes a message for a reply, on one line and without Markdown marks. */
export function toReplyTo(message: ReplyTo): ReplyTo {
  const text = withoutMarks(message.text.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1'))
    .replace(/\s+/g, ' ')
    .trim();
  return { id: message.id, role: message.role, text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text };
}

/** Reads a quote that came from a client or the database; undefined when it is not one. */
export function parseReplyTo(value: unknown): ReplyTo | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { id, role, text } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !id || typeof text !== 'string' || !text) return undefined;
  if (role !== 'user' && role !== 'assistant') return undefined;
  return { id: id.slice(0, MAX_ID), role, text: text.slice(0, MAX_TEXT + 1) };
}

export function replyAuthor(replyTo: ReplyTo): string {
  return replyTo.role === 'user' ? 'You' : 'Eevee';
}

/** The root message id of a thread: the message it replies to, or itself when it starts one. */
export function threadRootId(message: { id: string; replyTo?: ReplyTo }): string {
  return message.replyTo?.id ?? message.id;
}

/** How a reply connects to what sits above it in the main chat stream. */
export type ReplyConnectorMode = 'none' | 'adjacent' | 'quoted';

export function replyConnectorMode(
  prev: { id: string; replyTo?: ReplyTo } | undefined,
  current: { id: string; replyTo?: ReplyTo },
): ReplyConnectorMode {
  if (!current.replyTo) return 'none';
  if (prev && (prev.id === current.replyTo.id || prev.replyTo?.id === current.replyTo.id)) {
    return 'adjacent';
  }
  return 'quoted';
}

/**
 * What a reply's line starts from: the bubble right above, or a quote of the message it answers. A
 * divider between the two (`flushTop`) breaks the line, so the reply quotes its parent instead.
 */
export function replyJoin(reply: {
  link: ReplyConnectorMode;
  parentSide: 'left' | 'right' | null;
  replyTo: ReplyTo | undefined;
  flushTop: boolean;
}): { quote: ReplyTo | null; from: 'left' | 'right' } | null {
  if (reply.link === 'none' || !reply.replyTo) return null;
  if (reply.link === 'adjacent' && reply.parentSide && !reply.flushTop) return { quote: null, from: reply.parentSide };
  return { quote: reply.replyTo, from: reply.replyTo.role === 'user' ? 'right' : 'left' };
}

/** Counts how many messages in the stream belong to each thread root. */
export function replyCountByRoot(messages: readonly { id: string; replyTo?: ReplyTo }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of messages) {
    if (!m.replyTo) continue;
    counts.set(m.replyTo.id, (counts.get(m.replyTo.id) ?? 0) + 1);
  }
  return counts;
}

export function replySummaryLabel(count: number): string {
  return count === 1 ? '1 Reply' : `${count} Replies`;
}

/**
 * Whether Eevee quoting `targetIds` (a message and its thread root) tells the person anything. With
 * one message waiting, her answer lands right under it, so quoting that message, the one it replies
 * to or the one just before it adds nothing. With several waiting, the quote says which one she means.
 */
export function replyNeedsQuote(
  messages: readonly { id?: string; role: 'user' | 'model'; replyTo?: ReplyTo }[],
  targetIds: readonly string[],
): boolean {
  const latest = messages.at(-1);
  const previous = messages.at(-2);
  if (latest?.role !== 'user' || previous?.role === 'user') return true;
  const obvious = [latest.id, latest.replyTo?.id, previous?.id];
  return !targetIds.some((id) => obvious.includes(id));
}

/**
 * Gathers a thread's root message (when loaded) and every reply to it in chronological order. Eevee's
 * answer to a reply counts even when she did not quote anything, so the open thread shows it.
 */
export function collectThread<
  T extends { id: string; kind: 'user' | 'assistant'; text: string; at: number; replyTo?: ReplyTo },
>(
  messages: readonly T[],
  rootId: string,
): { root: T | undefined; rootQuote: ReplyTo | undefined; replies: T[] } {
  let root: T | undefined;
  const replies: T[] = [];
  for (const [i, m] of messages.entries()) {
    const prev = messages[i - 1];
    const answersReply =
      m.kind === 'assistant' && !m.replyTo && prev?.kind === 'user' && prev.replyTo?.id === rootId;
    if (m.id === rootId) root = m;
    else if (m.replyTo?.id === rootId || answersReply) replies.push(m);
  }
  replies.sort((a, b) => a.at - b.at);
  const rootQuote = root
    ? toReplyTo({ id: root.id, role: root.kind, text: root.text })
    : replies[0]?.replyTo;
  return { root, rootQuote, replies };
}

/** The message as Eevee reads it: what it answers first, then what the person wrote. */
export function withReplyContext(text: string, replyTo: ReplyTo | undefined): string {
  if (!replyTo) return text;
  const whose = replyTo.role === 'user' ? 'my own earlier message' : 'your message';
  return `[Replying to ${whose}: ${JSON.stringify(replyTo.text)}]\n\n${text}`;
}
