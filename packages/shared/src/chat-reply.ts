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

/** The message as Eevee reads it: what it answers first, then what the person wrote. */
export function withReplyContext(text: string, replyTo: ReplyTo | undefined): string {
  if (!replyTo) return text;
  const whose = replyTo.role === 'user' ? 'my own earlier message' : 'your message';
  return `[Replying to ${whose}: ${JSON.stringify(replyTo.text)}]\n\n${text}`;
}
