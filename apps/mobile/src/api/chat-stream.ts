import type { ReplyTo } from '@eevee/shared';
import { request } from './client';
import { parseChatSse, type ChatStreamEvent } from '../utils/chat-sse';

export interface ModelMessage {
  id?: string;
  role: 'user' | 'model';
  text: string;
  replyTo?: ReplyTo;
  attachmentIds?: string[];
  attachments?: { mimeType: string; dataBase64: string }[];
}

export async function streamChat(
  messages: ModelMessage[],
  onEvent: (event: ChatStreamEvent) => void,
  signal: AbortSignal,
  /** Eevee has the message and started on the answer. */
  onOpen: () => void,
): Promise<void> {
  const res = await request('/v1/chat/stream', {
    method: 'POST',
    body: { messages, mode: 'auto', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    signal,
  });
  if (!res.body) throw new Error('Eevee did not reply. Try again.');

  onOpen();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true });
      const parsed = parseChatSse(buffer);
      buffer = parsed.remainder;
      if (parsed.event) onEvent(parsed.event);
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
}
