import {
  ATTACHMENT_ONLY_TEXT,
  isReplyHidden,
  trackReceipt,
  withReplyContext,
  type ChatReceipt,
  type ReceiptTracker,
  type ReplyTo,
} from '@eevee/shared';
import * as Crypto from 'expo-crypto';
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { api, API_URL, authHeaders, errorMessage, uploadChatAttachment } from '@/api/client';
import { streamChat, type ModelMessage } from '@/api/chat-stream';
import type {
  Bootstrap,
  ChatAttachment,
  ChatLinkAttachment,
  CloudTask,
  InputRequestView,
  McpConnection,
  SessionUser,
  SyncedChatMessage,
} from '@/api/types';
import { mergeEntries, toEntry, type ChatEntry } from '@/utils/chat-timeline';
import type { CallRecord } from '@/utils/voice-call';
import { useToast } from './toast';

const PAGE = 40;
const CONTEXT_MESSAGES = 19;
const DEVICE_ID = `ios-${Crypto.randomUUID()}`;
const DEVICE_HEADERS = { 'x-eevee-device-id': DEVICE_ID };

export type LoadState = { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };

interface ChatApi {
  load: LoadState;
  retry(): void;
  /** What the chat shows: a reply joins once Eevee is writing it. */
  entries: ChatEntry[];
  /** Sent and Read for the newest message. */
  receipt: ChatReceipt | null;
  hasMore: boolean;
  loadOlder(): void;
  send(text: string, attachments?: ChatAttachment[], replyTo?: ReplyTo): void;
  saveCall(record: CallRecord): void;
}

interface AccountApi {
  user: SessionUser | null;
  setUser(user: SessionUser): void;
  tasks: CloudTask[];
  refreshTasks(): Promise<void>;
  taskAction(task: CloudTask, action: 'pause' | 'resume' | 'cancel', message?: string): Promise<void>;
  inputs: InputRequestView[];
  inputResolved(res: { request: InputRequestView; status: 'provided' | 'dismissed'; resumed?: boolean }): void;
  connections: McpConnection[];
  setConnections(update: (prev: McpConnection[]) => McpConnection[]): void;
  refreshConnections(): Promise<void>;
}

const ChatContext = createContext<ChatApi | null>(null);
const AccountContext = createContext<AccountApi | null>(null);

export function useChat(): ChatApi {
  const value = use(ChatContext);
  if (!value) throw new Error('useChat needs EeveeProvider');
  return value;
}

export function useAccount(): AccountApi {
  const value = use(AccountContext);
  if (!value) throw new Error('useAccount needs EeveeProvider');
  return value;
}

function upsertInputs(prev: InputRequestView[], next: InputRequestView[]): InputRequestView[] {
  const byId = new Map(prev.map((r) => [r.id, r]));
  for (const r of next) byId.set(r.id, r);
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

function saveMessages(messages: (SyncedChatMessage & { attachments?: ChatAttachment[] })[]) {
  return api('/v1/chat/messages', { method: 'POST', headers: DEVICE_HEADERS, body: { messages } });
}

/** The signed-in account's live state: chat, tasks, secure input requests and connections. */
export function EeveeProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [user, setUser] = useState<SessionUser | null>(null);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [streamingId, setStreamingId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<CloudTask[]>([]);
  const [inputs, setInputs] = useState<InputRequestView[]>([]);
  const [connections, setConnectionList] = useState<McpConnection[]>([]);
  const [receipt, setReceipt] = useState<ChatReceipt | null>(null);
  const abort = useRef<AbortController | null>(null);
  const receiptTracker = useRef<ReceiptTracker | null>(null);
  const loadingOlder = useRef(false);
  const loaded = useRef(false);

  const bootstrap = useCallback(async () => {
    try {
      const boot = await api<Bootstrap>(`/v1/bootstrap?limit=${PAGE}`);
      setUser(boot.user);
      setEntries((prev) => mergeEntries(prev, boot.messages.map(toEntry)));
      if (!loaded.current) setHasMore(boot.hasMoreMessages);
      setTasks(boot.tasks);
      setInputs(boot.inputs);
      if (boot.mcpConnections) setConnectionList(boot.mcpConnections);
      loaded.current = true;
      setLoad({ status: 'ready' });
    } catch (err) {
      // A failed background refresh keeps what is on screen.
      if (!loaded.current) setLoad({ status: 'error', message: errorMessage(err, 'Could not reach Eevee.') });
    }
  }, []);

  const refreshTasks = useCallback(async () => {
    const res = await api<{ tasks: CloudTask[] }>('/v1/tasks?limit=30&summary=1');
    setTasks(res.tasks);
  }, []);

  const refreshConnections = useCallback(async () => {
    const res = await api<{ connections: McpConnection[] }>('/v1/mcp/connections');
    setConnectionList(res.connections);
  }, []);

  // Live updates from other devices and background tasks. The socket closes in the background,
  // so coming back to the app reloads and reconnects.
  useEffect(() => {
    let socket: WebSocket | null = null;
    let ping: ReturnType<typeof setInterval> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let stopped = false;

    const onEvent = (data: Record<string, unknown>) => {
      switch (data.type) {
        case 'chat.upsert':
          if (Array.isArray(data.messages)) {
            const incoming = (data.messages as SyncedChatMessage[]).filter(
              (m) => typeof m?.id === 'string' && typeof m.at === 'number',
            );
            setEntries((prev) => mergeEntries(prev, incoming.map(toEntry)));
          }
          return;
        case 'chat.delete':
          setEntries((prev) => prev.filter((e) => e.id !== data.id));
          return;
        case 'chat.clear':
          setEntries([]);
          setHasMore(false);
          return;
        case 'task.updated':
          void refreshTasks().catch(() => undefined);
          return;
        case 'input.updated':
          if (data.request) setInputs((prev) => upsertInputs(prev, [data.request as InputRequestView]));
      }
    };

    const disconnect = () => {
      clearInterval(ping);
      clearTimeout(retry);
      retry = undefined;
      const old = socket;
      socket = null;
      old?.close();
    };

    const connect = (reload: boolean) => {
      disconnect();
      // React Native's WebSocket takes request headers, which the DOM type leaves out.
      const NativeWebSocket = WebSocket as unknown as new (
        url: string,
        protocols: string[],
        options: { headers: Record<string, string> },
      ) => WebSocket;
      const current = new NativeWebSocket(
        `${API_URL.replace(/^http/, 'ws')}/v1/chat/ws?deviceId=${DEVICE_ID}`,
        [],
        { headers: authHeaders() },
      );
      socket = current;
      current.onopen = () => {
        if (socket !== current) return;
        attempt = 0;
        if (reload) void bootstrap();
        ping = setInterval(() => {
          if (current.readyState === WebSocket.OPEN) current.send('{"type":"ping"}');
        }, 25_000);
      };
      current.onmessage = (event) => {
        if (socket !== current || typeof event.data !== 'string') return;
        try {
          onEvent(JSON.parse(event.data) as Record<string, unknown>);
        } catch {
          // Not a JSON event.
        }
      };
      current.onclose = () => {
        if (socket !== current || stopped) return;
        clearInterval(ping);
        socket = null;
        retry = setTimeout(() => connect(true), Math.min(2_000 * 2 ** attempt++, 30_000));
      };
    };

    void bootstrap();
    connect(false);
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void bootstrap();
        attempt = 0;
        if (!socket) connect(false);
      } else if (state === 'background') {
        disconnect();
      }
    });
    return () => {
      stopped = true;
      appState.remove();
      disconnect();
      abort.current?.abort();
    };
  }, [bootstrap, refreshTasks]);

  // Connections can lose their sign-in at any time; the avatar's dot is how the person finds out.
  useEffect(() => {
    const verify = () => {
      if (AppState.currentState !== 'active') return;
      api<{ connections: McpConnection[] }>('/v1/mcp/connections/verify', { method: 'POST', body: {} })
        .then((res) => setConnectionList(res.connections))
        .catch(() => undefined);
    };
    const first = setTimeout(verify, 2_500);
    const every = setInterval(verify, 5 * 60_000);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, []);

  const loadOlder = useCallback(() => {
    const oldest = entries[0];
    if (!hasMore || !oldest || loadingOlder.current) return;
    loadingOlder.current = true;
    api<{ messages: SyncedChatMessage[]; hasMore: boolean }>(
      `/v1/chat/messages?limit=${PAGE}&before=${oldest.at}&beforeId=${encodeURIComponent(oldest.id)}`,
    )
      .then((res) => {
        setEntries((prev) => mergeEntries(prev, res.messages.map(toEntry)));
        setHasMore(res.hasMore);
      })
      .catch(() => undefined) // Scrolling up again retries.
      .finally(() => {
        loadingOlder.current = false;
      });
  }, [entries, hasMore]);

  const send = useCallback(
    (text: string, attachments: ChatAttachment[] = [], replyTo?: ReplyTo) => {
      const prompt = text.trim();
      if (!prompt && attachments.length === 0) return;
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;

      const now = Date.now();
      const userId = Crypto.randomUUID();
      const replyId = Crypto.randomUUID();
      const forModel = (files: ChatAttachment[] | undefined) =>
        files?.length
          ? { attachments: files.map(({ mimeType, dataBase64 }) => ({ mimeType, dataBase64 })) }
          : {};
      const historyBase: ModelMessage[] = entries
        .filter(
          (e) => e.kind === 'user' || (e.kind === 'assistant' && !e.error && !e.streaming && e.text.trim() !== ''),
        )
        .slice(-CONTEXT_MESSAGES)
        .map((e) => {
          if (e.kind !== 'user') {
            return {
              id: e.id,
              role: 'model',
              text: e.kind === 'assistant' ? e.text : '',
              ...(e.kind === 'assistant' && e.replyTo ? { replyTo: e.replyTo } : {}),
            };
          }
          const storedIds = (e.images ?? []).flatMap((img) => (img.attachmentId ? [img.attachmentId] : []));
          return {
            id: e.id,
            role: 'user',
            text: withReplyContext(e.text, e.replyTo),
            ...(e.replyTo ? { replyTo: e.replyTo } : {}),
            ...(storedIds.length > 0 ? { attachmentIds: storedIds } : forModel(e.attachments)),
          };
        });

      setEntries((prev) => [
        ...prev,
        { id: userId, kind: 'user', text: prompt, at: now, ...(attachments.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}) },
        { id: replyId, kind: 'assistant', text: '', at: now + 1, streaming: true },
      ]);
      setStreamingId(replyId);
      receiptTracker.current?.cancel();
      const tracker = trackReceipt({ messageId: userId, replyId }, setReceipt);
      receiptTracker.current = tracker;

      const userMessage: SyncedChatMessage = {
        id: userId,
        role: 'user',
        text: prompt || ATTACHMENT_ONLY_TEXT,
        source: 'text',
        at: now,
        ...(replyTo ? { meta: { replyTo } } : {}),
      };

      const patchReply = (patch: {
        text?: string;
        at?: number;
        streaming?: boolean;
        error?: string;
        replyTo?: ReplyTo;
        links?: ChatLinkAttachment[];
      }) =>
        setEntries((prev) => prev.map((e) => (e.id === replyId && e.kind === 'assistant' ? { ...e, ...patch } : e)));

      const run = async () => {
        let reply = '';
        let firstCardAt = Infinity;
        // Eevee decides whether her answer quotes a message, so it starts without one.
        let effectiveReplyTo: ReplyTo | undefined;
        let attachedLinks: ChatLinkAttachment[] = [];

        // Upload images to the R2 bucket first so /v1/chat/messages and /v1/chat/stream stay tiny;
        // if an upload fails, fall back to inline base64 (server still writes to R2).
        const uploadedImages =
          attachments.length > 0
            ? await Promise.all(attachments.map((att) => uploadChatAttachment(att, userId))).catch(() => null)
            : [];
        if (uploadedImages && uploadedImages.length > 0) {
          setEntries((prev) =>
            prev.map((e) => (e.id === userId && e.kind === 'user' ? { ...e, images: uploadedImages } : e)),
          );
        }
        const uploadedIds = (uploadedImages ?? []).flatMap((img) => (img.attachmentId ? [img.attachmentId] : []));
        const history: ModelMessage[] = [
          ...historyBase,
          {
            id: userId,
            role: 'user',
            text: withReplyContext(prompt, replyTo),
            ...(replyTo ? { replyTo } : {}),
            ...(uploadedIds.length > 0 ? { attachmentIds: uploadedIds } : forModel(attachments)),
          },
        ];

        // Saved right away so web and desktop show it while Eevee is still answering.
        const userMessageWithImages =
          uploadedImages && uploadedImages.length > 0
            ? {
                ...userMessage,
                meta: {
                  ...(replyTo ? { replyTo } : {}),
                  images: uploadedImages,
                },
              }
            : { ...userMessage, ...(attachments.length ? { attachments } : {}) };
        const userMessageSaved = saveMessages([userMessageWithImages]).then(
          () => {
            tracker.delivered();
            return true;
          },
          () => false,
        );

        try {
          await streamChat(
            history,
            (event) => {
              if (event.text) {
                reply += event.text;
              }
              if (event.replyTo) {
                effectiveReplyTo = event.replyTo;
                patchReply({ replyTo: effectiveReplyTo });
              }
              if (event.links.length) {
                const seen = new Set(attachedLinks.map((l) => l.url.toLowerCase()));
                for (const link of event.links) {
                  const key = link.url.toLowerCase();
                  if (!seen.has(key)) {
                    seen.add(key);
                    attachedLinks = [...attachedLinks, link];
                  }
                }
              }
              for (const card of [...event.inputRequests, ...event.mcpRequests]) {
                firstCardAt = Math.min(firstCardAt, card.createdAt);
              }
              if (event.inputRequests.length) setInputs((prev) => upsertInputs(prev, event.inputRequests));
              if (event.mcpRequests.length) {
                setEntries((prev) =>
                  mergeEntries(
                    prev,
                    event.mcpRequests.map((r) => ({
                      id: r.id,
                      kind: 'assistant' as const,
                      text: '',
                      at: r.createdAt,
                      mcpRequest: r,
                    })),
                  ),
                );
              }
              if (event.startedTask) void refreshTasks().catch(() => undefined);
            },
            controller.signal,
            tracker.opened,
          );
          tracker.replied();
          // The reply introduces the cards it created, so it has to sort above them.
          const at = Math.min(Date.now(), firstCardAt - 1);
          const assistantMeta =
            effectiveReplyTo || attachedLinks.length > 0
              ? {
                  ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
                  ...(attachedLinks.length > 0 ? { links: attachedLinks } : {}),
                }
              : undefined;
          patchReply({
            text: reply,
            at,
            streaming: false,
            ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
            ...(attachedLinks.length > 0 ? { links: attachedLinks } : {}),
          });
          setEntries((prev) => [...prev].sort((a, b) => a.at - b.at));
          // The images only go up again if the first save failed.
          const savedAlready = await userMessageSaved;
          void saveMessages([
            savedAlready ? userMessage : userMessageWithImages,
            ...(reply.trim() || attachedLinks.length > 0
              ? [
                  {
                    id: replyId,
                    role: 'assistant' as const,
                    text: reply,
                    source: 'text' as const,
                    at,
                    ...(assistantMeta ? { meta: assistantMeta } : {}),
                  },
                ]
              : []),
          ]).catch(() => undefined);
        } catch (err) {
          tracker.failed();
          patchReply({ streaming: false, ...(controller.signal.aborted ? {} : { error: errorMessage(err) }) });
        } finally {
          setStreamingId((id) => (id === replyId ? null : id));
        }
      };
      void run();
    },
    [entries, refreshTasks],
  );

  const saveCall = useCallback((record: CallRecord) => {
    const message: SyncedChatMessage = {
      id: Crypto.randomUUID(),
      role: 'call',
      text: JSON.stringify({ ...record, status: 'ended' }),
      source: 'voice',
      at: record.startedAt,
    };
    setEntries((prev) => mergeEntries(prev, [toEntry(message)]));
    void saveMessages([message]).catch(() => undefined);
  }, []);

  const taskAction = useCallback(
    async (task: CloudTask, action: 'pause' | 'resume' | 'cancel', message?: string) => {
      try {
        await api(`/v1/tasks/${encodeURIComponent(task.id)}/${action}`, {
          method: 'POST',
          body: message ? { message } : {},
        });
        const status = { pause: 'paused', resume: 'running', cancel: 'cancelled' }[action];
        setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, status, updatedAt: Date.now() } : t)));
        void refreshTasks().catch(() => undefined);
      } catch (err) {
        toast.error(`Could not ${action} the task`, errorMessage(err));
      }
    },
    [refreshTasks, toast],
  );

  const inputResolved = useCallback<AccountApi['inputResolved']>(
    ({ request, status }) => {
      setInputs((prev) => upsertInputs(prev, [request]));
      if (request.taskId) void refreshTasks().catch(() => undefined);
      // Names the request only, never the values, so Eevee can carry on.
      else if (status === 'provided' && streamingId === null) send(`I provided ${request.title}.`);
    },
    [refreshTasks, send, streamingId],
  );

  const retry = useCallback(() => {
    setLoad({ status: 'loading' });
    void bootstrap();
  }, [bootstrap]);

  const shownEntries = useMemo(() => entries.filter((e) => !isReplyHidden(e, receipt)), [entries, receipt]);
  const chat = useMemo<ChatApi>(
    () => ({ load, retry, entries: shownEntries, receipt, hasMore, loadOlder, send, saveCall }),
    [load, retry, shownEntries, receipt, hasMore, loadOlder, send, saveCall],
  );
  const account = useMemo<AccountApi>(
    () => ({
      user,
      setUser,
      tasks,
      refreshTasks,
      taskAction,
      inputs,
      inputResolved,
      connections,
      setConnections: setConnectionList,
      refreshConnections,
    }),
    [user, tasks, refreshTasks, taskAction, inputs, inputResolved, connections, refreshConnections],
  );

  return (
    <AccountContext value={account}>
      <ChatContext value={chat}>{children}</ChatContext>
    </AccountContext>
  );
}
