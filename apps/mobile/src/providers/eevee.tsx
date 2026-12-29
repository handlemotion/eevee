import {
  ATTACHMENT_ONLY_TEXT,
  isReplyHidden,
  isRetryableTransportError,
  outboxRetryDelayMs,
  trackReceipt,
  type ActiveChatTurn,
  type ChatReceipt,
  type OutboxCallRecord,
  type OutboxChatMessage,
  type OutboxItem,
  type ReceiptTracker,
  type ReplyTo,
} from '@eevee/shared';
import * as Crypto from 'expo-crypto';
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { api, API_URL, authHeaders, errorMessage, getAuthToken, uploadChatAttachment } from '@/api/client';
import type {
  Bootstrap,
  ChatAttachment,
  CloudTask,
  InputRequestView,
  McpConnection,
  McpConnectRequestView,
  SessionUser,
  SyncedChatMessage,
} from '@/api/types';
import { loadBootstrapCache, saveBootstrapCache } from '@/utils/bootstrap-cache';
import { consumePrefetchedBootstrap } from '@/utils/bootstrap-prefetch';
import { loadMobileOutbox, saveMobileOutbox } from '@/utils/chat-outbox';
import { mergeEntries, toEntry, type ChatEntry } from '@/utils/chat-timeline';
import type { CallRecord } from '@/utils/voice-call';
import { useToast } from './toast';

const PAGE = 40;
const DEVICE_ID = `ios-${Crypto.randomUUID()}`;
const DEVICE_HEADERS = { 'x-eevee-device-id': DEVICE_ID };

export type LoadState = { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };

interface DurableSendResponse {
  ok: true;
  status: 'accepted';
  message: SyncedChatMessage;
  turn: {
    id: string;
    userMessageId: string;
    replyId: string;
    status: 'queued' | 'running' | 'completed';
  };
}

interface ChatApi {
  load: LoadState;
  retry(): void;
  /** What the chat shows: a reply joins once Eevee is writing it. */
  entries: ChatEntry[];
  /** Sending (clock), Sent (one check), and Read (two blue checks) for the newest message. */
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

function outboxToEntries(items: OutboxItem[]): ChatEntry[] {
  return items.map((item) =>
    item.kind === 'call'
      ? {
          id: item.id,
          kind: 'call' as const,
          at: item.startedAt,
          endedAt: item.endedAt,
          active: false,
          callCount: 1,
          durationMs: Math.max(0, item.endedAt - item.startedAt),
        }
      : {
          id: item.id,
          kind: 'user' as const,
          text: item.text,
          at: item.at,
          ...(item.images?.length ? { images: item.images } : {}),
          ...(item.attachments?.length
            ? {
                attachments: item.attachments.map(({ id, name, mimeType, dataBase64 }) => ({
                  id,
                  name,
                  mimeType,
                  dataBase64,
                })),
              }
            : {}),
          ...(item.replyTo ? { replyTo: item.replyTo } : {}),
        },
  );
}

/** The signed-in account's live state: durable chat outbox, tasks, secure input requests and connections. */
export function EeveeProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const [initialCache] = useState<Bootstrap | null>(() => loadBootstrapCache(getAuthToken()));
  const [load, setLoad] = useState<LoadState>(() => (initialCache ? { status: 'ready' } : { status: 'loading' }));
  const [user, setUser] = useState<SessionUser | null>(() => initialCache?.user ?? null);
  const [entries, setEntries] = useState<ChatEntry[]>(() => {
    const outbox = loadMobileOutbox(initialCache?.user.id);
    if (!initialCache) return outboxToEntries(outbox);
    return mergeEntries(initialCache.messages.map(toEntry), outboxToEntries(outbox));
  });
  const [hasMore, setHasMore] = useState(() => Boolean(initialCache?.hasMoreMessages));
  const [tasks, setTasks] = useState<CloudTask[]>(() => initialCache?.tasks ?? []);
  const [inputs, setInputs] = useState<InputRequestView[]>(() => initialCache?.inputs ?? []);
  const [connections, setConnectionList] = useState<McpConnection[]>(() => initialCache?.mcpConnections ?? []);
  const [receipt, setReceipt] = useState<ChatReceipt | null>(null);

  const userIdRef = useRef<string | undefined>(initialCache?.user.id);
  const outboxRef = useRef<OutboxItem[]>(loadMobileOutbox(initialCache?.user.id));
  const outboxFlushingRef = useRef(false);
  const outboxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const receiptTrackerRef = useRef<ReceiptTracker | null>(null);
  const receiptMessageIdRef = useRef<string | null>(null);
  const activeTurnRef = useRef<ActiveChatTurn | null>(null);
  const activePollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wsOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const loadingOlder = useRef(false);
  const loaded = useRef(Boolean(initialCache));
  const serverSynced = useRef(false);
  const bootstrapInFlightRef = useRef<Promise<void> | null>(null);

  const persistOutbox = useCallback((next: OutboxItem[]) => {
    outboxRef.current = next;
    saveMobileOutbox(next, userIdRef.current);
  }, []);

  const startOrUpdateReceipt = useCallback(
    (messageId: string, replyId: string, initialPhase: 'sending' | 'sent' | 'read' | 'typing'): ReceiptTracker => {
      if (receiptMessageIdRef.current === messageId && receiptTrackerRef.current) {
        if (initialPhase === 'sent') receiptTrackerRef.current.delivered(replyId);
        else if (initialPhase === 'read' || initialPhase === 'typing') receiptTrackerRef.current.opened(replyId);
        return receiptTrackerRef.current;
      }
      receiptTrackerRef.current?.cancel();
      receiptMessageIdRef.current = messageId;
      const tracker = trackReceipt({ messageId, replyId, initialPhase }, (next) => {
        if (mountedRef.current) setReceipt(next);
      });
      receiptTrackerRef.current = tracker;
      return tracker;
    },
    [],
  );

  const stopActivePoll = useCallback(() => {
    if (activePollTimerRef.current) {
      clearInterval(activePollTimerRef.current);
      activePollTimerRef.current = null;
    }
  }, []);

  const bootstrapRef = useRef<() => Promise<void>>(async () => undefined);

  const ensureActivePoll = useCallback(() => {
    if (activePollTimerRef.current) return;
    activePollTimerRef.current = setInterval(() => {
      if (!mountedRef.current || !activeTurnRef.current) {
        stopActivePoll();
        return;
      }
      if (AppState.currentState !== 'active') return;
      if (!wsOpenRef.current || Date.now() - activeTurnRef.current.startedAt > 12_000) {
        void bootstrapRef.current();
      }
    }, 3_000);
  }, [stopActivePoll]);

  const syncActiveTurn = useCallback(
    (turn: ActiveChatTurn | null | undefined) => {
      if (turn === undefined) return;
      activeTurnRef.current = turn;
      if (turn) {
        startOrUpdateReceipt(turn.messageId, turn.replyId, turn.status === 'running' ? 'read' : 'sent');
        ensureActivePoll();
      } else {
        stopActivePoll();
        const hasPendingOutbox = outboxRef.current.some((item) => item.kind === 'message');
        if (!hasPendingOutbox && receiptTrackerRef.current) {
          receiptTrackerRef.current.replied();
        }
      }
    },
    [ensureActivePoll, startOrUpdateReceipt, stopActivePoll],
  );

  const bootstrap = useCallback(async () => {
    if (bootstrapInFlightRef.current) return bootstrapInFlightRef.current;
    const run = (async () => {
      try {
        const token = getAuthToken();
        const boot = await (consumePrefetchedBootstrap(token) ?? api<Bootstrap>(`/v1/bootstrap?limit=${PAGE}`));
        if (!mountedRef.current) return;
        userIdRef.current = boot.user.id;
        setUser(boot.user);

        // Reconcile local outbox against server state: anything already in D1 is delivered.
        const diskOutbox = loadMobileOutbox(boot.user.id);
        const mergedOutbox = new Map<string, OutboxItem>();
        for (const item of diskOutbox) mergedOutbox.set(item.id, item);
        for (const item of outboxRef.current) mergedOutbox.set(item.id, item);
        const remoteIds = new Set(boot.messages.map((m) => m.id));
        const remaining = [...mergedOutbox.values()].filter((item) => !remoteIds.has(item.id));
        persistOutbox(remaining);

        setEntries((prev) => mergeEntries(prev, [...boot.messages.map(toEntry), ...outboxToEntries(remaining)]));
        if (!serverSynced.current) setHasMore(boot.hasMoreMessages);
        setTasks(boot.tasks);
        setInputs(boot.inputs);
        if (boot.mcpConnections) setConnectionList(boot.mcpConnections);
        loaded.current = true;
        serverSynced.current = true;
        setLoad({ status: 'ready' });

        // Persist slim snapshot off the commit path so the next cold launch renders immediately.
        setTimeout(() => saveBootstrapCache(token, boot), 0);

        const lastPending = [...remaining].reverse().find((item) => item.kind === 'message');
        if (lastPending) {
          startOrUpdateReceipt(lastPending.id, Crypto.randomUUID(), 'sending');
        } else if ('activeTurn' in boot) {
          syncActiveTurn(boot.activeTurn ?? null);
        }
      } catch (err) {
        // A failed background refresh keeps what is on screen.
        if (!loaded.current) setLoad({ status: 'error', message: errorMessage(err, 'Could not reach Eevee.') });
      } finally {
        bootstrapInFlightRef.current = null;
      }
    })();
    bootstrapInFlightRef.current = run;
    return run;
  }, [persistOutbox, startOrUpdateReceipt, syncActiveTurn]);

  bootstrapRef.current = bootstrap;

  const refreshTasks = useCallback(async () => {
    const res = await api<{ tasks: CloudTask[] }>('/v1/tasks?limit=30&summary=1');
    setTasks(res.tasks);
  }, []);

  const refreshConnections = useCallback(async () => {
    const res = await api<{ connections: McpConnection[] }>('/v1/mcp/connections');
    setConnectionList(res.connections);
  }, []);

  const flushOutboxRef = useRef<(force?: boolean) => Promise<void>>(async () => undefined);

  const scheduleOutboxRetry = useCallback((delayMs: number) => {
    if (!mountedRef.current) return;
    if (outboxTimerRef.current) clearTimeout(outboxTimerRef.current);
    outboxTimerRef.current = setTimeout(() => {
      outboxTimerRef.current = null;
      void flushOutboxRef.current(false);
    }, Math.max(250, delayMs));
  }, []);

  const flushOutbox = useCallback(
    async (force = false) => {
      if (!mountedRef.current || outboxFlushingRef.current) return;
      if (outboxRef.current.length === 0) return;
      outboxFlushingRef.current = true;
      try {
        while (mountedRef.current && outboxRef.current.length > 0) {
          const item = outboxRef.current[0]!;
          const now = Date.now();
          if (!force && item.nextAttemptAt > now) {
            scheduleOutboxRetry(item.nextAttemptAt - now);
            break;
          }

          if (item.kind === 'call') {
            try {
              await saveMessages([
                {
                  id: item.id,
                  role: 'call',
                  text: JSON.stringify({
                    startedAt: item.startedAt,
                    endedAt: item.endedAt,
                    status: 'ended',
                    turns: item.turns.slice(-60),
                  }),
                  source: 'voice',
                  at: item.startedAt,
                },
              ]);
              persistOutbox(outboxRef.current.filter((entry) => entry.id !== item.id));
              continue;
            } catch (err) {
              if (isRetryableTransportError(err)) {
                const attempts = item.attempts + 1;
                const delay = outboxRetryDelayMs(attempts);
                persistOutbox(
                  outboxRef.current.map((entry) =>
                    entry.id === item.id ? { ...entry, attempts, nextAttemptAt: Date.now() + delay } : entry,
                  ),
                );
                scheduleOutboxRetry(delay);
                break;
              }
              persistOutbox(outboxRef.current.filter((entry) => entry.id !== item.id));
              continue;
            }
          }

          let currentItem: OutboxChatMessage = item;
          try {
            // Upload images to R2 once so retries never re-upload large base64 payloads.
            if (currentItem.attachments?.length && !currentItem.images?.length) {
              const uploaded = await Promise.all(
                currentItem.attachments.map((att) => uploadChatAttachment(att, currentItem.id)),
              ).catch(() => null);
              if (uploaded && uploaded.length > 0) {
                currentItem = { ...currentItem, images: uploaded };
                persistOutbox(
                  outboxRef.current.map((entry) => (entry.id === currentItem.id ? currentItem : entry)),
                );
                setEntries((prev) =>
                  prev.map((entry) =>
                    entry.id === currentItem.id && entry.kind === 'user' ? { ...entry, images: uploaded } : entry,
                  ),
                );
              }
            }

            const res = await api<DurableSendResponse>('/v1/chat/send', {
              method: 'POST',
              headers: DEVICE_HEADERS,
              body: {
                id: currentItem.id,
                text: currentItem.text,
                at: currentItem.at,
                ...(currentItem.replyTo ? { replyTo: currentItem.replyTo } : {}),
                ...(currentItem.images?.length
                  ? { images: currentItem.images }
                  : currentItem.attachments?.length
                    ? {
                        attachments: currentItem.attachments.map(({ name, mimeType, dataBase64 }) => ({
                          name,
                          mimeType,
                          dataBase64,
                        })),
                      }
                    : {}),
                mode: currentItem.mode ?? 'auto',
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              },
            });

            persistOutbox(outboxRef.current.filter((entry) => entry.id !== currentItem.id));

            // Transition Sending (clock) -> Sent (one check) the moment the server accepts the message.
            const tracker = startOrUpdateReceipt(currentItem.id, res.turn.replyId, 'sending');
            tracker.delivered(res.turn.replyId);
            if (res.turn.status === 'running') {
              tracker.opened(res.turn.replyId);
            }
            if (res.turn.status !== 'completed') {
              activeTurnRef.current = {
                messageId: currentItem.id,
                replyId: res.turn.replyId,
                status: res.turn.status === 'running' ? 'running' : 'queued',
                startedAt: Date.now(),
              };
              ensureActivePoll();
            }
          } catch (err) {
            if (isRetryableTransportError(err)) {
              // Network drop / offline / 5xx: keep clock icon and retry automatically, never an error bubble.
              const attempts = currentItem.attempts + 1;
              const delay = outboxRetryDelayMs(attempts);
              persistOutbox(
                outboxRef.current.map((entry) =>
                  entry.id === currentItem.id ? { ...currentItem, attempts, nextAttemptAt: Date.now() + delay } : entry,
                ),
              );
              scheduleOutboxRetry(delay);
              break;
            }
            // Permanent 4xx error (e.g. billing limit): drop from outbox and surface a clean toast.
            persistOutbox(outboxRef.current.filter((entry) => entry.id !== currentItem.id));
            if (receiptMessageIdRef.current === currentItem.id) {
              receiptTrackerRef.current?.cancel();
              receiptTrackerRef.current = null;
              receiptMessageIdRef.current = null;
              setReceipt(null);
            }
            toast.error('Could not send message', errorMessage(err));
          }
        }
      } finally {
        outboxFlushingRef.current = false;
      }
    },
    [ensureActivePoll, persistOutbox, scheduleOutboxRetry, startOrUpdateReceipt, toast],
  );

  flushOutboxRef.current = flushOutbox;

  // Live updates from other devices and durable server turns. The socket closes in the background,
  // so coming back to the app reloads, reconnects, and flushes any queued outbox messages.
  useEffect(() => {
    mountedRef.current = true;
    let socket: WebSocket | null = null;
    let ping: ReturnType<typeof setInterval> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let stopped = false;

    const onEvent = (data: Record<string, unknown>) => {
      switch (data.type) {
        case 'connected':
          if ('activeTurn' in data) {
            syncActiveTurn((data.activeTurn as ActiveChatTurn | null) ?? null);
          }
          return;
        case 'chat.turn': {
          const status = typeof data.status === 'string' ? data.status : '';
          const messageId = typeof data.messageId === 'string' ? data.messageId : '';
          const replyId = typeof data.replyId === 'string' ? data.replyId : '';
          if (status === 'opened' && messageId && replyId) {
            activeTurnRef.current = { messageId, replyId, status: 'running', startedAt: Date.now() };
            const tracker = startOrUpdateReceipt(messageId, replyId, 'sent');
            tracker.opened(replyId);
            ensureActivePoll();
            return;
          }
          if (status === 'typing' && typeof data.active === 'boolean') {
            if (!messageId || receiptMessageIdRef.current === messageId) {
              receiptTrackerRef.current?.setTyping(data.active);
            }
            return;
          }
          if (status === 'completed') {
            if (!messageId || activeTurnRef.current?.messageId === messageId) {
              activeTurnRef.current = null;
              stopActivePoll();
            }
            if (!messageId || receiptMessageIdRef.current === messageId) {
              receiptTrackerRef.current?.replied();
            }
            if (Array.isArray(data.inputRequests) && data.inputRequests.length > 0) {
              setInputs((prev) => upsertInputs(prev, data.inputRequests as InputRequestView[]));
            }
            if (Array.isArray(data.mcpRequests) && data.mcpRequests.length > 0) {
              const mcpReqs = data.mcpRequests as McpConnectRequestView[];
              setEntries((prev) =>
                mergeEntries(
                  prev,
                  mcpReqs.map((r) => ({
                    id: r.id,
                    kind: 'assistant' as const,
                    text: '',
                    at: r.createdAt,
                    mcpRequest: r,
                  })),
                ),
              );
            }
            if (Array.isArray(data.startedTasks) && data.startedTasks.length > 0) {
              void refreshTasks().catch(() => undefined);
            }
            return;
          }
          if (status === 'failed') {
            if (!messageId || activeTurnRef.current?.messageId === messageId) {
              activeTurnRef.current = null;
              stopActivePoll();
            }
            if (!messageId || receiptMessageIdRef.current === messageId) {
              receiptTrackerRef.current?.failed();
            }
            return;
          }
          return;
        }
        case 'chat.upsert':
          if (Array.isArray(data.messages)) {
            const incoming = (data.messages as SyncedChatMessage[]).filter(
              (m) => typeof m?.id === 'string' && typeof m.at === 'number',
            );
            for (const m of incoming) {
              if (m.role === 'assistant' && !m.error) {
                if (activeTurnRef.current?.replyId === m.id || receiptMessageIdRef.current !== null) {
                  receiptTrackerRef.current?.replied();
                }
              }
            }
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
      wsOpenRef.current = false;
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
        wsOpenRef.current = true;
        attempt = 0;
        if (reload) void bootstrap();
        void flushOutboxRef.current(true);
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
        wsOpenRef.current = false;
        socket = null;
        retry = setTimeout(() => connect(true), Math.min(2_000 * 2 ** attempt++, 30_000));
      };
    };

    void bootstrap();
    if (outboxRef.current.length > 0) {
      const lastPending = [...outboxRef.current].reverse().find((item) => item.kind === 'message');
      if (lastPending) startOrUpdateReceipt(lastPending.id, Crypto.randomUUID(), 'sending');
      void flushOutboxRef.current(true);
    }
    connect(false);
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void bootstrap();
        void flushOutboxRef.current(true);
        attempt = 0;
        if (!socket) connect(false);
      } else if (state === 'background') {
        disconnect();
      }
    });
    return () => {
      stopped = true;
      mountedRef.current = false;
      appState.remove();
      disconnect();
      stopActivePoll();
      if (outboxTimerRef.current) {
        clearTimeout(outboxTimerRef.current);
        outboxTimerRef.current = null;
      }
      receiptTrackerRef.current?.cancel();
    };
  }, [bootstrap, ensureActivePoll, refreshTasks, startOrUpdateReceipt, stopActivePoll, syncActiveTurn]);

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

      const now = Date.now();
      const userId = Crypto.randomUUID();
      const pendingReplyId = Crypto.randomUUID();

      const outboxItem: OutboxChatMessage = {
        kind: 'message',
        id: userId,
        text: prompt || ATTACHMENT_ONLY_TEXT,
        at: now,
        ...(replyTo ? { replyTo } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        mode: 'auto',
        attempts: 0,
        nextAttemptAt: 0,
      };

      setEntries((prev) => [
        ...prev,
        {
          id: userId,
          kind: 'user',
          text: prompt,
          at: now,
          ...(attachments.length ? { attachments } : {}),
          ...(replyTo ? { replyTo } : {}),
        },
      ]);

      startOrUpdateReceipt(userId, pendingReplyId, 'sending');
      persistOutbox([...outboxRef.current, outboxItem]);
      void flushOutbox(true);
    },
    [flushOutbox, persistOutbox, startOrUpdateReceipt],
  );

  const saveCall = useCallback(
    (record: CallRecord) => {
      const id = Crypto.randomUUID();
      const message: SyncedChatMessage = {
        id,
        role: 'call',
        text: JSON.stringify({ ...record, status: 'ended' }),
        source: 'voice',
        at: record.startedAt,
      };
      setEntries((prev) => mergeEntries(prev, [toEntry(message)]));
      const callItem: OutboxCallRecord = {
        kind: 'call',
        id,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        turns: record.turns,
        attempts: 0,
        nextAttemptAt: 0,
      };
      persistOutbox([...outboxRef.current, callItem]);
      void flushOutbox(true);
    },
    [flushOutbox, persistOutbox],
  );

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
      else if (status === 'provided') send(`I provided ${request.title}.`);
    },
    [refreshTasks, send],
  );

  const retry = useCallback(() => {
    setLoad({ status: 'loading' });
    void bootstrap();
  }, [bootstrap]);

  const shownEntries = useMemo(() => {
    const visible = entries.filter((e) => !isReplyHidden(e, receipt));
    if (receipt?.phase === 'typing') {
      const last = visible.at(-1);
      const hasReply = visible.some((e) => e.id === receipt.replyId);
      if (last && last.id === receipt.messageId && !hasReply) {
        return [
          ...visible,
          { id: receipt.replyId, kind: 'assistant' as const, text: '', at: last.at + 1, streaming: true },
        ];
      }
    }
    return visible;
  }, [entries, receipt]);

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
