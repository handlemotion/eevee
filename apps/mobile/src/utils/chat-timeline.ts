import {
  LEGACY_VOICE_CALL_GAP_MS,
  parseReplyTo,
  replyConnectorMode,
  receiptForLatest,
  replyCountByRoot,
  SESSION_GAP_MS,
  type ChatReceipt,
  type InputRequestView,
  type McpConnectRequestView,
  type ReceiptPhase,
  type ReplyConnectorMode,
  type ReplyTo,
} from '@eevee/shared';
import type {
  ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
  ChatLinkAttachment,
  CloudTask,
  SyncedChatMessage,
} from '@/api/types';
import { isTaskActive } from './tasks';

export interface UserEntry {
  id: string;
  kind: 'user';
  text: string;
  at: number;
  voice?: boolean;
  attachments?: ChatAttachment[];
  /** The same images as stored on the server, when they were sent from another device. */
  images?: ChatImageAttachment[];
  replyTo?: ReplyTo;
}

export interface AssistantEntry {
  id: string;
  kind: 'assistant';
  text: string;
  at: number;
  voice?: boolean;
  mcpRequest?: McpConnectRequestView;
  images?: ChatImageAttachment[];
  files?: ChatFileAttachment[];
  links?: ChatLinkAttachment[];
  replyTo?: ReplyTo;
  streaming?: boolean;
  error?: string;
}

export interface CallEntry {
  id: string;
  kind: 'call';
  at: number;
  endedAt: number;
  active: boolean;
  callCount: number;
  durationMs: number;
}

export type ChatEntry = UserEntry | AssistantEntry | CallEntry;

export type TimelineItem =
  | UserEntry
  | AssistantEntry
  | CallEntry
  | { id: string; kind: 'task'; task: CloudTask; at: number }
  | { id: string; kind: 'input_request'; request: InputRequestView; at: number }
  | { id: string; kind: 'mcp_request'; request: McpConnectRequestView; at: number };

/** One row of the chat list: an item plus how it sits against the row above it. */
export interface TimelineRow {
  item: TimelineItem;
  /** Set when this row starts a new conversation. */
  dividerAt: number | null;
  /** Same speaker as the row above, so the bubbles sit close together. */
  isRun: boolean;
  /** Directly under a divider or a call row, which bring their own spacing. */
  flushTop: boolean;
  /** The next row starts a new conversation (gets a session divider). */
  beforeDivider: boolean;
  isFirst: boolean;
  /** How this reply connects to what sits above it: curved line from adjacent, dimmed quote + line, or none. */
  replyLink: ReplyConnectorMode;
  /** Which side the reply connector starts from (the parent bubble's side). */
  replyParentSide: 'left' | 'right' | null;
  /** Root message id when this row belongs to a thread. */
  threadRootId: string | null;
  /** Shown on the last reply of a thread so "N Replies" appears once underneath it. */
  threadCount: number;
  /** Sent or Read, only while the user's message is the last row. */
  receipt: ReceiptPhase | null;
}

export function toEntry(m: SyncedChatMessage): ChatEntry {
  if (m.role === 'call') {
    let parsed: { startedAt?: unknown; endedAt?: unknown; status?: unknown } = {};
    try {
      parsed = JSON.parse(m.text) as typeof parsed;
    } catch {
      // Older call rows stored a plain summary; the message time is all they need.
    }
    const at = typeof parsed.startedAt === 'number' ? parsed.startedAt : m.at;
    const endedAt = typeof parsed.endedAt === 'number' ? parsed.endedAt : at;
    return {
      id: m.id,
      kind: 'call',
      at,
      endedAt,
      active: parsed.status === 'active',
      callCount: 1,
      durationMs: Math.max(0, endedAt - at),
    };
  }
  const voice = m.source === 'voice';
  const replyTo = parseReplyTo(m.meta?.replyTo);
  const images = m.meta?.images?.length ? { images: m.meta.images } : {};
  if (m.role === 'user') return { id: m.id, kind: 'user', text: m.text, at: m.at, voice, ...images, ...(replyTo ? { replyTo } : {}) };
  return {
    id: m.id,
    kind: 'assistant',
    text: m.text,
    at: m.at,
    voice,
    ...(m.meta?.mcpRequest ? { mcpRequest: m.meta.mcpRequest } : {}),
    ...images,
    ...(m.meta?.files?.length ? { files: m.meta.files } : {}),
    ...(m.meta?.links?.length ? { links: m.meta.links } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(m.error ? { error: m.error } : {}),
  };
}

/** Server copies win, except over a reply still streaming here and over images only this phone has. */
export function mergeEntries(prev: ChatEntry[], incoming: ChatEntry[]): ChatEntry[] {
  if (incoming.length === 0) return prev;
  const byId = new Map(prev.map((e) => [e.id, e]));
  for (const item of incoming) {
    const existing = byId.get(item.id);
    if (existing?.kind === 'assistant' && existing.streaming) continue;
    if (existing?.kind === 'user' && item.kind === 'user' && existing.attachments) {
      byId.set(item.id, { ...item, text: existing.text, attachments: existing.attachments });
    } else {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()].sort((a, b) => a.at - b.at);
}

function mergeCalls(a: CallEntry, b: CallEntry): CallEntry {
  return {
    ...a,
    endedAt: b.endedAt,
    callCount: a.callCount + b.callCount,
    durationMs: a.durationMs + b.durationMs,
  };
}

export function buildTimeline(
  entries: ChatEntry[],
  tasks: readonly CloudTask[],
  inputRequests: readonly InputRequestView[],
  hasMore: boolean,
): TimelineItem[] {
  const out: TimelineItem[] = [];
  // Calls used to be stored as one bubble per spoken turn; fold those into a call row.
  // The assertion stops TypeScript narrowing it to null: the helpers below assign it too.
  let legacyCall = null as CallEntry | null;

  const pushCall = (call: CallEntry) => {
    const prev = out[out.length - 1];
    if (prev?.kind === 'call') out[out.length - 1] = mergeCalls(prev, call);
    else out.push(call);
  };
  const flushLegacy = () => {
    if (legacyCall) pushCall(legacyCall);
    legacyCall = null;
  };

  for (const entry of entries) {
    if (entry.kind === 'call') {
      flushLegacy();
      // A call in progress is already shown by the orb above the composer.
      if (!entry.active) pushCall(entry);
    } else if (entry.kind === 'assistant' && entry.mcpRequest) {
      flushLegacy();
      out.push({ id: entry.id, kind: 'mcp_request', request: entry.mcpRequest, at: entry.at });
    } else if (entry.voice && !(entry.kind === 'assistant' && entry.error)) {
      const open = legacyCall;
      if (open && entry.at - open.endedAt <= LEGACY_VOICE_CALL_GAP_MS) {
        legacyCall = { ...open, endedAt: entry.at, durationMs: entry.at - open.at };
      } else {
        flushLegacy();
        legacyCall = {
          id: `voice-call-${entry.id}`,
          kind: 'call',
          at: entry.at,
          endedAt: entry.at,
          active: false,
          callCount: 1,
          durationMs: 0,
        };
      }
    } else {
      flushLegacy();
      out.push(entry);
    }
  }
  flushLegacy();

  const oldestAt = entries[0]?.at;
  /** Its place in the conversation is in a page that has not been loaded yet. */
  const isAbove = (at: number) => hasMore && oldestAt !== undefined && at < oldestAt;
  for (const task of tasks) {
    if (!isTaskActive(task) && isAbove(task.createdAt)) continue;
    out.push({ id: `task-${task.id}`, kind: 'task', task, at: task.createdAt });
  }
  for (const request of inputRequests) {
    if (request.status !== 'pending' && isAbove(request.createdAt)) continue;
    out.push({ id: `input-${request.id}`, kind: 'input_request', request, at: request.createdAt });
  }
  return out.sort((a, b) => a.at - b.at);
}

export function toRows(items: TimelineItem[], receipt: ChatReceipt | null = null): TimelineRow[] {
  const shownReceipt = receiptForLatest(items, receipt);
  const side = (item: TimelineItem) => (item.kind === 'call' ? 'call' : item.kind === 'user' ? 'me' : 'eevee');
  const replyOf = (item: TimelineItem): ReplyTo | undefined =>
    item.kind === 'user' || item.kind === 'assistant' ? item.replyTo : undefined;

  const replyMessages = items.filter((i): i is UserEntry | AssistantEntry => i.kind === 'user' || i.kind === 'assistant');
  const counts = replyCountByRoot(replyMessages);
  const lastReplyIndex = new Map<string, number>();
  items.forEach((item, idx) => {
    const r = replyOf(item);
    if (r) lastReplyIndex.set(r.id, idx);
  });

  return items.map((item, index) => {
    const prev = items[index - 1];
    const next = items[index + 1];
    const prevEnd = prev?.kind === 'call' ? prev.endedAt : prev?.at;
    const itemEnd = item.kind === 'call' ? item.endedAt : item.at;
    const newSession = prevEnd === undefined || item.at - prevEnd >= SESSION_GAP_MS;
    const beforeDivider = next !== undefined && next.at - itemEnd >= SESSION_GAP_MS;
    const replyTo = replyOf(item);
    const prevMsg = prev && (prev.kind === 'user' || prev.kind === 'assistant') ? prev : undefined;
    const replyLink: ReplyConnectorMode = replyTo ? replyConnectorMode(prevMsg, { id: item.id, replyTo }) : 'none';
    const replyParentSide: 'left' | 'right' | null =
      replyLink === 'adjacent' && prevMsg
        ? prevMsg.kind === 'user'
          ? 'right'
          : 'left'
        : replyLink === 'quoted' && replyTo
          ? replyTo.role === 'user'
            ? 'right'
            : 'left'
          : null;
    const rootId = replyTo?.id ?? (counts.has(item.id) ? item.id : null);
    const threadCount = replyTo && lastReplyIndex.get(replyTo.id) === index ? (counts.get(replyTo.id) ?? 0) : 0;

    return {
      item,
      dividerAt: newSession ? item.at : null,
      isRun: !newSession && prev !== undefined && side(prev) === side(item),
      flushTop: newSession || prev?.kind === 'call',
      beforeDivider,
      isFirst: index === 0,
      replyLink,
      replyParentSide,
      threadRootId: rootId,
      threadCount,
      receipt: shownReceipt?.messageId === item.id ? shownReceipt.phase : null,
    };
  });
}
