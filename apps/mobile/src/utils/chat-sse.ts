import { parseReplyTo, type InputRequestView, type McpConnectRequestView, type ReplyTo } from '@eevee/shared';

export interface ChatStreamEvent {
  text: string;
  startedTask: boolean;
  inputRequests: InputRequestView[];
  mcpRequests: McpConnectRequestView[];
  replyTo?: ReplyTo;
}

/** Reads the complete `data:` lines in `buffer`; the unfinished last line comes back as `remainder`. */
export function parseChatSse(buffer: string): { event: ChatStreamEvent | null; remainder: string } {
  const lines = buffer.replace(/\r\n/g, '\n').split('\n');
  const remainder = lines.pop() ?? '';
  const event: ChatStreamEvent = { text: '', startedTask: false, inputRequests: [], mcpRequests: [] };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data) as {
        candidates?: { content?: { parts?: { text?: unknown }[] } }[];
        eeveeMeta?: {
          startedTasks?: unknown[];
          inputRequests?: InputRequestView[];
          mcpRequests?: McpConnectRequestView[];
          replyTo?: unknown;
        };
      };
      for (const part of parsed.candidates?.[0]?.content?.parts ?? []) {
        if (typeof part?.text === 'string') event.text += part.text;
      }
      const meta = parsed.eeveeMeta;
      if (meta?.startedTasks?.length) event.startedTask = true;
      for (const r of meta?.inputRequests ?? []) {
        if (typeof r?.id === 'string' && typeof r.title === 'string') event.inputRequests.push(r);
      }
      for (const r of meta?.mcpRequests ?? []) {
        if (typeof r?.id === 'string' && typeof r.name === 'string' && typeof r.url === 'string') {
          event.mcpRequests.push(r);
        }
      }
      const replyTo = parseReplyTo(meta?.replyTo);
      if (replyTo) event.replyTo = replyTo;
    } catch {
      // Skip a malformed chunk; the rest of the reply is still good.
    }
  }

  const empty =
    !event.text && !event.startedTask && !event.inputRequests.length && !event.mcpRequests.length && !event.replyTo;
  return { event: empty ? null : event, remainder };
}
