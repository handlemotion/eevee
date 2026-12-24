import { randomUUID } from 'node:crypto';
import {
  ATTACHMENT_ONLY_TEXT,
  EEVEE_CHAT_SYSTEM_INSTRUCTION,
  LIVE_INTERACTIONS_API_BASE,
  formatCurrentTimeContext,
  formatDesktopContextHint,
  parseChatLinks,
  parseDesktopClientActions,
  type ChatLinkAttachment,
  type DesktopClientAction,
  type DesktopContext,
  parseReplyTo,
  trackReceipt,
  type ChatReceipt,
  type ReceiptTracker,
} from '@eevee/shared';
import type { BackendClient, CloudTaskRecord, SyncedChatMessage } from '../backend-client.js';
import type { ComputerTaskRunner } from '../cua/task-runner.js';
import type { DesktopStore } from '../secrets.js';
import type { ChatStore } from './store.js';
import type {
  AssistantChatEntry,
  CallChatEntry,
  ChatAttachment,
  ChatStateSnapshot,
  ChatStreamMessage,
  ChatThinkingMode,
  ChatTrace,
  TaskChatEntry,
  TaskStatus,
  UserChatEntry,
  VoicePhase,
} from './types.js';

const TASK_POLL_INTERVAL_MS = 3_000;
const TERMINAL_TASK_STATUSES = new Set<TaskStatus>(['completed', 'failed', 'cancelled']);

export interface StartedTaskPayload {
  taskId: string;
  title?: string;
  description: string;
  target: 'cloud' | 'computer';
  status: string;
}

export interface ParsedSseResult {
  textDelta: string;
  searchQueries: string[];
  startedTasks: StartedTaskPayload[];
  links: ChatLinkAttachment[];
  clientActions: DesktopClientAction[];
  errorMessage?: string;
  remainder: string;
}

/**
 * Parses SSE chunks from Gemini's `:streamGenerateContent?alt=sse` endpoint
 * (and Eevee's unified `/v1/chat/stream` agent response).
 * Preserves incomplete trailing lines in `remainder` for the next read.
 */
export function parseGeminiSseChunk(buffer: string): ParsedSseResult {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const remainder = lines.pop() ?? '';
  let textDelta = '';
  const searchQueries: string[] = [];
  const startedTasks: StartedTaskPayload[] = [];
  const links: ChatLinkAttachment[] = [];
  const clientActions: DesktopClientAction[] = [];
  let errorMessage: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;

    let parsed: {
      error?: unknown;
      message?: unknown;
      candidates?: Array<{
        content?: { parts?: Array<{ text?: unknown }> };
        groundingMetadata?: { webSearchQueries?: unknown };
      }>;
      groundingMetadata?: { webSearchQueries?: unknown };
      eeveeMeta?: {
        links?: unknown;
        clientActions?: unknown;
        startedTasks?: Array<{
          taskId?: unknown;
          title?: unknown;
          description?: unknown;
          target?: unknown;
          status?: unknown;
        }>;
      };
    };
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }

    if (parsed.error) {
      errorMessage =
        typeof parsed.message === 'string' && parsed.message.trim()
          ? parsed.message.trim()
          : typeof parsed.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : 'Chat stream failed.';
    }

    const candidate = parsed.candidates?.[0];
    const parts = candidate?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (typeof part?.text === 'string' && part.text.length > 0) {
          textDelta += part.text;
        }
      }
    }

    const queries = candidate?.groundingMetadata?.webSearchQueries ?? parsed.groundingMetadata?.webSearchQueries;
    if (Array.isArray(queries)) {
      for (const q of queries) {
        if (typeof q === 'string' && q.trim() !== '') {
          searchQueries.push(q.trim());
        }
      }
    }

    const tasks = parsed.eeveeMeta?.startedTasks;
    if (Array.isArray(tasks)) {
      for (const t of tasks) {
        if (typeof t?.taskId === 'string' && t.taskId.trim() && typeof t?.description === 'string') {
          startedTasks.push({
            taskId: t.taskId.trim(),
            ...(typeof t.title === 'string' && t.title.trim() ? { title: t.title.trim() } : {}),
            description: t.description,
            target: t.target === 'computer' ? 'computer' : 'cloud',
            status: typeof t.status === 'string' ? t.status : 'provisioning',
          });
        }
      }
    }
    links.push(...parseChatLinks(parsed.eeveeMeta?.links));
    clientActions.push(...parseDesktopClientActions(parsed.eeveeMeta?.clientActions));
  }

  return {
    textDelta,
    searchQueries,
    startedTasks,
    links,
    clientActions,
    ...(errorMessage ? { errorMessage } : {}),
    remainder,
  };
}

function mapTaskStatus(raw: string): TaskStatus {
  switch (raw) {
    case 'queued':
    case 'provisioning':
    case 'running':
    case 'paused':
    case 'completed':
    case 'failed':
    case 'cancelled':
      return raw;
    case 'done':
    case 'succeeded':
      return 'completed';
    case 'error':
      return 'failed';
    default:
      return 'running';
  }
}

export interface ChatServiceDeps {
  chatStore: ChatStore;
  desktopStore: DesktopStore;
  getBackend: () => BackendClient;
  getComputerTaskRunner?: () => ComputerTaskRunner | undefined;
  isCuaInstalled?: () => boolean;
  onStateChange: (snapshot: ChatStateSnapshot) => void;
  /** Runs local actions the chat agent asked for (e.g. copy text to the clipboard). */
  onClientActions?: (actions: DesktopClientAction[]) => void;
  fetchImpl?: typeof fetch;
  taskPollIntervalMs?: number;
}

function parseSyncedChatEntry(m: SyncedChatMessage): UserChatEntry | AssistantChatEntry | CallChatEntry {
  if (m.role === 'call') {
    try {
      const parsed = JSON.parse(m.text) as {
        startedAt?: number;
        endedAt?: number;
        status?: 'active' | 'ended';
        summary?: string;
        turns?: Array<{ source?: string; text?: string; at?: number }>;
      };
      const turns = Array.isArray(parsed.turns)
        ? parsed.turns
            .filter((t): t is { source: 'user' | 'model'; text: string; at: number } =>
              (t?.source === 'user' || t?.source === 'model') && typeof t.text === 'string',
            )
            .map((t) => ({
              source: t.source,
              text: t.text,
              at: typeof t.at === 'number' ? t.at : m.at,
            }))
        : [];
      return {
        id: m.id,
        kind: 'call',
        startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : m.at,
        endedAt: typeof parsed.endedAt === 'number' ? parsed.endedAt : m.at,
        status: parsed.status === 'active' ? 'active' : 'ended',
        ...(typeof parsed.summary === 'string' ? { summary: parsed.summary } : {}),
        turns,
      };
    } catch {
      return {
        id: m.id,
        kind: 'call',
        startedAt: m.at,
        endedAt: m.at,
        status: 'ended',
        summary: m.text.slice(0, 90) || 'Voice call',
        turns: [],
      };
    }
  }
  const replyTo = parseReplyTo(m.meta?.replyTo);
  if (m.role === 'assistant') {
    return {
      id: m.id,
      kind: 'assistant',
      text: m.text,
      at: m.at,
      source: m.source === 'voice' ? 'voice' : 'text',
      ...(m.meta ? { meta: m.meta } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(m.error ? { error: m.error } : {}),
    };
  }
  return {
    id: m.id,
    kind: 'user',
    text: m.text,
    at: m.at,
    source: m.source === 'voice' ? 'voice' : 'text',
    mode: 'chat',
    ...(Array.isArray(m.meta?.images) && m.meta.images.length > 0 ? { images: m.meta.images } : {}),
    ...(replyTo ? { replyTo } : {}),
  };
}

function cloudTaskToEntry(t: CloudTaskRecord, existingEntryId?: string): TaskChatEntry {
  return {
    id: existingEntryId ?? `task-${t.id}`,
    kind: 'task',
    taskId: t.id,
    description: t.description,
    target: t.target,
    status: mapTaskStatus(t.status),
    ...(t.stdout !== null && t.stdout !== undefined && t.stdout !== '' ? { output: t.stdout } : {}),
    ...(t.stderr !== null && t.stderr !== undefined && t.stderr !== '' ? { stderr: t.stderr } : {}),
    ...(t.error !== null && t.error !== undefined && t.error !== '' ? { error: t.error } : {}),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt ?? t.createdAt,
    ...(t.finishedAt !== null && t.finishedAt !== undefined ? { finishedAt: t.finishedAt } : {}),
  };
}

export class ChatService {
  private streamingEntryId: string | null = null;
  private streamAbort: AbortController | null = null;
  private receipt: ChatReceipt | undefined;
  private receiptTracker: ReceiptTracker | null = null;
  private activeCallEntryId: string | null = null;
  private readonly taskTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private voicePhase: VoicePhase = 'idle';
  private voiceMuted = false;
  private voiceError: { message: string; at: number } | undefined;
  private disposed = false;
  private syncWs: WebSocket | null = null;
  private syncPingTimer: ReturnType<typeof setInterval> | null = null;
  private syncReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncReconnectAttempt = 0;
  private syncStarted = false;
  private syncHasConnectedOnce = false;

  constructor(private readonly deps: ChatServiceDeps) {}

  getSnapshot(): ChatStateSnapshot {
    return {
      entries: this.deps.chatStore.list(),
      streamingEntryId: this.streamingEntryId,
      ...(this.receipt ? { receipt: this.receipt } : {}),
      activeTaskIds: Array.from(this.taskTimers.keys()),
      voicePhase: this.voicePhase,
      voiceMuted: this.voiceMuted,
      ...(this.voiceError ? { voiceError: this.voiceError } : {}),
    };
  }

  private emit(): void {
    this.deps.onStateChange(this.getSnapshot());
  }

  setVoiceState(phase: VoicePhase, muted: boolean): void {
    const prevPhase = this.voicePhase;
    if (prevPhase === phase && this.voiceMuted === muted) return;
    this.voicePhase = phase;
    this.voiceMuted = muted;
    if (phase === 'connecting') this.voiceError = undefined;

    if (phase === 'live' && prevPhase !== 'live') {
      this.ensureActiveCallEntry();
    } else if (prevPhase === 'live' && phase !== 'live') {
      this.finalizeActiveCallEntry();
    }

    this.emit();
  }

  /** Surfaces a failed call in the chat window; the voice renderer itself is hidden. */
  setVoiceError(message: string): void {
    this.voiceError = { message, at: Date.now() };
    this.emit();
  }

  private ensureActiveCallEntry(): string {
    if (this.activeCallEntryId) {
      const existing = this.deps.chatStore.getById(this.activeCallEntryId);
      if (existing && existing.kind === 'call' && existing.status === 'active') {
        return existing.id;
      }
    }
    const id = randomUUID();
    const entry: CallChatEntry = {
      id,
      kind: 'call',
      startedAt: Date.now(),
      status: 'active',
      turns: [],
    };
    this.deps.chatStore.append(entry);
    this.activeCallEntryId = id;
    return id;
  }

  private finalizeActiveCallEntry(): void {
    const id = this.activeCallEntryId;
    this.activeCallEntryId = null;
    if (!id) return;

    const current = this.deps.chatStore.getById(id);
    if (!current || current.kind !== 'call') return;

    // Drop empty calls with no speech.
    if (current.turns.length === 0) {
      this.deps.chatStore.remove(id);
      return;
    }

    const endedAt = Date.now();
    const firstUserTurn = current.turns.find((t) => t.source === 'user')?.text;
    const summary = firstUserTurn
      ? firstUserTurn.length > 90
        ? `${firstUserTurn.slice(0, 87)}…`
        : firstUserTurn
      : `${current.turns.length} voice ${current.turns.length === 1 ? 'turn' : 'turns'}`;

    const finalized = this.deps.chatStore.update(id, (entry) =>
      entry.kind === 'call'
        ? {
            ...entry,
            status: 'ended',
            endedAt,
            summary,
          }
        : entry,
    );

    // Sync finalized call card to D1 so web & other devices show the same call bubble.
    if (finalized && finalized.kind === 'call' && this.deps.desktopStore.getCloudSession() !== undefined) {
      const deviceId = this.deps.desktopStore.getOrCreateDeviceId();
      void this.deps
        .getBackend()
        .saveChatMessages(
          [
            {
              id: finalized.id,
              role: 'call',
              source: 'voice',
              text: JSON.stringify({
                startedAt: finalized.startedAt,
                endedAt: finalized.endedAt,
                status: finalized.status,
                summary: finalized.summary,
                turns: finalized.turns.slice(-60),
              }),
              at: finalized.startedAt,
            },
          ],
          deviceId,
        )
        .catch(() => undefined);
    }
  }

  deleteEntry(entryId: string): void {
    if (this.activeCallEntryId === entryId) {
      this.activeCallEntryId = null;
    }
    if (!this.deps.chatStore.remove(entryId)) return;
    if (this.deps.desktopStore.getCloudSession() !== undefined) {
      const deviceId = this.deps.desktopStore.getOrCreateDeviceId();
      void this.deps.getBackend().deleteChatMessage(entryId, deviceId).catch(() => undefined);
    }
    this.emit();
  }

  insertContextDivider(label = 'Fresh context'): void {
    this.deps.chatStore.insertContextDivider(label);
    this.emit();
  }

  clearHistory(): void {
    this.stopStreaming();
    this.activeCallEntryId = null;
    for (const timer of this.taskTimers.values()) clearTimeout(timer);
    this.taskTimers.clear();
    this.deps.chatStore.clearHistory();
    if (this.deps.desktopStore.getCloudSession() !== undefined) {
      const deviceId = this.deps.desktopStore.getOrCreateDeviceId();
      void this.deps.getBackend().clearChatMessages(deviceId).catch(() => undefined);
    }
    this.emit();
  }

  async syncFromCloud(options?: { backfillLocal?: boolean }): Promise<void> {
    if (this.disposed || this.deps.desktopStore.getCloudSession() === undefined) return;
    try {
      const backend = this.deps.getBackend();
      const deviceId = this.deps.desktopStore.getOrCreateDeviceId();
      const [msgRes, taskRes] = await Promise.all([
        backend.listChatMessages(200).catch(() => null),
        typeof backend.listTasks === 'function' ? backend.listTasks(30).catch(() => null) : Promise.resolve(null),
      ]);
      if (this.disposed) return;

      const remoteList = Array.isArray(msgRes?.messages) ? msgRes.messages : [];
      const remoteIds = new Set(remoteList.map((m) => m.id));
      const remoteEntries = remoteList.map(parseSyncedChatEntry);

      const existingTaskEntryIdByTaskId = new Map<string, string>();
      for (const entry of this.deps.chatStore.list()) {
        if (entry.kind === 'task' && entry.taskId) {
          existingTaskEntryIdByTaskId.set(entry.taskId, entry.id);
        }
      }
      const remoteTasks = Array.isArray(taskRes?.tasks) ? taskRes.tasks : [];
      const remoteTaskEntries = remoteTasks.map((t) =>
        cloudTaskToEntry(t, existingTaskEntryIdByTaskId.get(t.id)),
      );

      const changed = this.deps.chatStore.upsertMany([...remoteEntries, ...remoteTaskEntries]);
      for (const taskEntry of remoteTaskEntries) {
        if (!TERMINAL_TASK_STATUSES.has(taskEntry.status) && !this.taskTimers.has(taskEntry.taskId)) {
          this.scheduleTaskPoll(taskEntry.id, taskEntry.taskId);
        }
      }
      if (changed) {
        this.emit();
      }

      if (options?.backfillLocal && msgRes !== null) {
        const toPush: Array<{
          id: string;
          role: 'user' | 'assistant' | 'call';
          text: string;
          source: 'text' | 'voice';
          meta?: Record<string, unknown>;
          attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
          at: number;
        }> = [];
        for (const entry of this.deps.chatStore.list()) {
          if (remoteIds.has(entry.id)) continue;
          if (entry.kind === 'user' && (entry.text.trim() || (entry.attachments?.length ?? 0) > 0)) {
            const uploaded =
              entry.attachments && entry.attachments.length > 0
                ? await this.uploadAttachmentsToCloud(backend, entry.id, entry.attachments)
                : null;
            if (uploaded && uploaded.length > 0) {
              this.deps.chatStore.update(entry.id, (cur) =>
                cur.kind === 'user' ? { ...cur, images: uploaded } : cur,
              );
            }
            toPush.push({
              id: entry.id,
              role: 'user',
              text: entry.text.trim() || ATTACHMENT_ONLY_TEXT,
              source: entry.source ?? 'text',
              ...(uploaded && uploaded.length > 0
                ? { meta: { images: uploaded } }
                : entry.attachments && entry.attachments.length > 0
                  ? { attachments: entry.attachments }
                  : {}),
              at: entry.at,
            });
          } else if (entry.kind === 'assistant' && !entry.streaming && !entry.error && entry.text.trim()) {
            toPush.push({
              id: entry.id,
              role: 'assistant',
              text: entry.text,
              source: entry.source ?? 'text',
              at: entry.at,
            });
          } else if (entry.kind === 'call' && entry.status === 'ended' && entry.turns.length > 0) {
            toPush.push({
              id: entry.id,
              role: 'call',
              source: 'voice',
              text: JSON.stringify({
                startedAt: entry.startedAt,
                endedAt: entry.endedAt,
                status: entry.status,
                summary: entry.summary,
                turns: entry.turns.slice(-60),
              }),
              at: entry.startedAt,
            });
          }
        }
        for (let i = 0; i < toPush.length; i += 50) {
          await backend.saveChatMessages(toPush.slice(i, i + 50), deviceId).catch(() => undefined);
        }
      }
    } catch {
      // Best-effort sync; reconnect/next poll will retry.
    }
  }

  startCloudSync(): void {
    if (this.disposed || this.deps.desktopStore.getCloudSession() === undefined) return;
    if (this.syncStarted) {
      void this.syncFromCloud();
      return;
    }
    this.syncStarted = true;
    this.syncReconnectAttempt = 0;
    void this.syncFromCloud({ backfillLocal: true });
    this.connectSyncWebSocket();
  }

  stopCloudSync(): void {
    this.syncStarted = false;
    this.syncHasConnectedOnce = false;
    this.syncReconnectAttempt = 0;
    if (this.syncReconnectTimer) {
      clearTimeout(this.syncReconnectTimer);
      this.syncReconnectTimer = null;
    }
    if (this.syncPingTimer) {
      clearInterval(this.syncPingTimer);
      this.syncPingTimer = null;
    }
    if (this.syncWs) {
      try {
        this.syncWs.close(1000, 'sign_out');
      } catch {}
      this.syncWs = null;
    }
  }

  private connectSyncWebSocket(): void {
    if (this.disposed || !this.syncStarted) return;
    if (this.deps.desktopStore.getCloudSession() === undefined) {
      this.stopCloudSync();
      return;
    }
    if (typeof WebSocket !== 'function') return;

    const deviceId = this.deps.desktopStore.getOrCreateDeviceId();
    const { url, token } = this.deps.getBackend().getChatWebSocketConfig(deviceId);
    if (!token) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(url, {
        headers: { authorization: `Bearer ${token}` },
      } as unknown as string[]);
    } catch {
      this.scheduleSyncReconnect();
      return;
    }

    this.syncWs = ws;

    ws.addEventListener('open', () => {
      if (this.syncWs !== ws) return;
      const isReconnect = this.syncHasConnectedOnce;
      this.syncHasConnectedOnce = true;
      this.syncReconnectAttempt = 0;
      if (isReconnect) {
        void this.syncFromCloud();
      }
      if (this.syncPingTimer) clearInterval(this.syncPingTimer);
      this.syncPingTimer = setInterval(() => {
        if (this.syncWs === ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'ping' }));
          } catch {}
        }
      }, 25_000);
      this.syncPingTimer.unref?.();
    });

    ws.addEventListener('message', (event) => {
      if (this.syncWs !== ws) return;
      const raw = typeof event.data === 'string' ? event.data : '';
      if (!raw) return;
      let parsed: Record<string, unknown>;
      try {
        const obj = JSON.parse(raw);
        if (typeof obj !== 'object' || obj === null) return;
        parsed = obj as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleSyncEvent(parsed);
    });

    const onDisconnect = () => {
      if (this.syncWs !== ws) return;
      this.syncWs = null;
      if (this.syncPingTimer) {
        clearInterval(this.syncPingTimer);
        this.syncPingTimer = null;
      }
      this.scheduleSyncReconnect();
    };

    ws.addEventListener('close', onDisconnect);
    ws.addEventListener('error', onDisconnect);
  }

  private scheduleSyncReconnect(): void {
    if (this.disposed || !this.syncStarted || this.syncReconnectTimer) return;
    const delayMs = Math.min(2_000 * 2 ** this.syncReconnectAttempt, 30_000);
    this.syncReconnectAttempt += 1;
    this.syncReconnectTimer = setTimeout(() => {
      this.syncReconnectTimer = null;
      this.connectSyncWebSocket();
    }, delayMs);
    this.syncReconnectTimer.unref?.();
  }

  private handleSyncEvent(event: Record<string, unknown>): void {
    if (event.type === 'chat.upsert' && Array.isArray(event.messages)) {
      const entries = (event.messages as SyncedChatMessage[])
        .filter((m) => m && typeof m.id === 'string' && typeof m.at === 'number')
        .map(parseSyncedChatEntry);
      if (entries.length > 0 && this.deps.chatStore.upsertMany(entries)) {
        this.emit();
      }
      return;
    }
    if (event.type === 'chat.delete' && typeof event.id === 'string') {
      if (this.deps.chatStore.remove(event.id)) {
        this.emit();
      }
      return;
    }
    if (event.type === 'chat.clear') {
      this.deps.chatStore.clearHistory();
      this.emit();
      return;
    }
    if (event.type === 'task.updated') {
      void this.syncFromCloud();
    }
  }

  appendVoiceTurn(source: 'user' | 'model', text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const now = Date.now();
    const callId = this.ensureActiveCallEntry();
    this.deps.chatStore.update(callId, (entry) =>
      entry.kind === 'call'
        ? {
            ...entry,
            turns: [...entry.turns, { source, text: trimmed, at: now }],
          }
        : entry,
    );
    this.emit();
  }

  stopStreaming(): void {
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = null;
    }
    if (this.streamingEntryId) {
      const id = this.streamingEntryId;
      this.streamingEntryId = null;
      this.deps.chatStore.update(id, (entry) =>
        entry.kind === 'assistant' ? { ...entry, streaming: false } : entry,
      );
      this.emit();
    }
  }

  private async uploadAttachmentsToCloud(
    backend: BackendClient,
    messageId: string,
    attachments: ChatAttachment[],
  ): Promise<Array<{ id: string; title: string; mimeType: string; attachmentId: string; sizeBytes?: number }> | null> {
    if (attachments.length === 0 || typeof backend.uploadChatAttachment !== 'function') return null;
    try {
      const results = await Promise.all(
        attachments.map(async (att) => {
          const bytes = new Uint8Array(Buffer.from(att.dataBase64, 'base64'));
          const res = await backend.uploadChatAttachment({
            messageId,
            name: att.name,
            mimeType: att.mimeType,
            bytes,
          });
          return res.attachment;
        }),
      );
      return results.every((r) => Boolean(r?.attachmentId)) ? results : null;
    } catch {
      return null;
    }
  }

  async sendChatMessage(input: {
    text: string;
    thinking: ChatThinkingMode;
    attachments?: ChatAttachment[];
    /** Lightweight metadata about what the user has open (app, window, URL; clipboard only when asked). */
    desktopContext?: DesktopContext | Promise<DesktopContext | undefined>;
  }): Promise<void> {
    const trimmed = input.text.trim();
    const attachments = input.attachments ?? [];
    if (!trimmed && attachments.length === 0) return;

    // Abort any prior in-flight stream so responses never interleave.
    if (this.streamAbort) {
      this.stopStreaming();
    }

    const now = Date.now();
    const userEntry: UserChatEntry = {
      id: randomUUID(),
      kind: 'user',
      text: trimmed,
      at: now,
      source: 'text',
      mode: 'chat',
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    this.deps.chatStore.append(userEntry);

    const assistantId = randomUUID();
    const assistantEntry: AssistantChatEntry = {
      id: assistantId,
      kind: 'assistant',
      text: '',
      at: now + 1,
      source: 'text',
      streaming: true,
    };
    this.deps.chatStore.append(assistantEntry);
    this.streamingEntryId = assistantId;
    this.receiptTracker?.cancel();
    // Reports 'sending' at once, which puts the message on screen.
    const tracker = trackReceipt({ messageId: userEntry.id, replyId: assistantId }, (next) => {
      this.receipt = next;
      if (!this.disposed) this.emit();
    });
    this.receiptTracker = tracker;

    const cloudSession = this.deps.desktopStore.getCloudSession();
    const deviceId = this.deps.desktopStore.getOrCreateDeviceId();
    const backend = this.deps.getBackend();
    const uploadedImages =
      cloudSession !== undefined && attachments.length > 0
        ? await this.uploadAttachmentsToCloud(backend, userEntry.id, attachments)
        : null;
    if (uploadedImages && uploadedImages.length > 0) {
      this.deps.chatStore.update(userEntry.id, (entry) =>
        entry.kind === 'user' ? { ...entry, images: uploadedImages } : entry,
      );
      this.emit();
    }

    const contextMessages = this.deps.chatStore.getRecentContextTurns(20);
    const savedUserBase = {
      id: userEntry.id,
      role: 'user' as const,
      text: trimmed || ATTACHMENT_ONLY_TEXT,
      source: 'text' as const,
      at: now,
    };
    const userMessageWithImages =
      uploadedImages && uploadedImages.length > 0
        ? { ...savedUserBase, meta: { images: uploadedImages } }
        : { ...savedUserBase, ...(attachments.length > 0 ? { attachments } : {}) };

    let userMessageSaved: Promise<boolean> = Promise.resolve(false);
    if (cloudSession !== undefined) {
      // Push the user prompt immediately so web and iPhone see it live.
      userMessageSaved = backend
        .saveChatMessages([userMessageWithImages], deviceId)
        .then(
          () => {
            tracker.delivered();
            return true;
          },
          () => false,
        );
    }
    const localKey = this.deps.desktopStore.getApiKey().key;
    const settings = this.deps.desktopStore.getSettings();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const controller = new AbortController();
    this.streamAbort = controller;

    let accumulatedText = '';
    const seenQueries = new Set<string>();
    const traces: ChatTrace[] = [];
    let attachedLinks: ChatLinkAttachment[] = [];

    const appendDelta = (
      delta: string,
      queries: string[],
      startedTasks?: StartedTaskPayload[],
      clientActions?: DesktopClientAction[],
      links?: ChatLinkAttachment[],
    ) => {
      if (clientActions && clientActions.length > 0) {
        try {
          this.deps.onClientActions?.(clientActions);
        } catch {
          // A failed local action never breaks the reply.
        }
      }
      let changed = false;
      if (delta.length > 0) {
        accumulatedText += delta;
      }
      if (Array.isArray(links) && links.length > 0) {
        const seenUrls = new Set(attachedLinks.map((l) => l.url.toLowerCase()));
        for (const link of links) {
          const key = link.url.toLowerCase();
          if (!seenUrls.has(key)) {
            seenUrls.add(key);
            attachedLinks = [...attachedLinks, link];
            changed = true;
          }
        }
      }
      for (const q of queries) {
        if (!seenQueries.has(q)) {
          seenQueries.add(q);
          traces.push({
            id: `search-${seenQueries.size}`,
            label: `Searched: ${q}`,
            status: 'done',
          });
          changed = true;
        }
      }
      if (Array.isArray(startedTasks) && startedTasks.length > 0) {
        for (const t of startedTasks) {
          const existing = this.deps.chatStore
            .list()
            .find((e) => e.kind === 'task' && e.taskId === t.taskId);
          if (!existing) {
            const taskEntryId = `task-${t.taskId}`;
            const ts = Date.now();
            this.deps.chatStore.append({
              id: taskEntryId,
              kind: 'task',
              taskId: t.taskId,
              ...(t.title ? { title: t.title } : {}),
              description: t.description,
              target: t.target,
              status: mapTaskStatus(t.status),
              createdAt: ts,
              updatedAt: ts,
            });
            this.scheduleTaskPoll(taskEntryId, t.taskId);
            changed = true;
          }
        }
      }
      if (!changed) return;
      if (traces.length > 0) {
        this.deps.chatStore.update(assistantId, (entry) =>
          entry.kind === 'assistant'
            ? {
                ...entry,
                traces: [...traces],
              }
            : entry,
        );
      }
      this.emit();
    };

    // Resolved after the bubbles are on screen so sampling the active window never delays them.
    const desktopContext = await Promise.resolve(input.desktopContext).catch(() => undefined);

    try {
      if (cloudSession !== undefined) {
        await this.deps.getBackend().streamChat(
          {
            messages: contextMessages,
            mode: input.thinking,
            timeZone,
            ...(desktopContext ? { desktopContext } : {}),
          },
          appendDelta,
          controller.signal,
          this.deps.fetchImpl,
          tracker.opened,
        );
      } else if (localKey !== undefined && localKey.trim() !== '') {
        await this.streamDirectGemini(
          localKey.trim(),
          contextMessages,
          input.thinking,
          settings.systemInstruction,
          timeZone,
          appendDelta,
          controller.signal,
          desktopContext,
          tracker.opened,
        );
      } else {
        tracker.failed();
        this.deps.chatStore.update(assistantId, (entry) =>
          entry.kind === 'assistant'
            ? {
                ...entry,
                streaming: false,
                error: 'Sign in to Eevee or add a Gemini API key in Settings.',
              }
            : entry,
        );
        return;
      }

      tracker.replied();
      if (!accumulatedText.trim() && attachedLinks.length === 0 && traces.length === 0) {
        this.deps.chatStore.remove(assistantId);
      } else {
        this.deps.chatStore.update(assistantId, (entry) =>
          entry.kind === 'assistant'
            ? {
                ...entry,
                text: accumulatedText || entry.text,
                streaming: false,
                ...(attachedLinks.length > 0 ? { meta: { ...(entry.meta ?? {}), links: attachedLinks } } : {}),
                ...(traces.length > 0 ? { traces: [...traces] } : {}),
              }
            : entry,
        );
      }

      // Best-effort async reflection into cross-device memory & synced chat history when signed in.
      if (cloudSession !== undefined && (accumulatedText.trim() !== '' || attachedLinks.length > 0)) {
        const backend = this.deps.getBackend();
        const replyAt = Date.now();
        if (accumulatedText.trim() !== '') {
          void backend
            .ingestSessionMemory({
              sessionId: 'desktop-chat',
              deviceId: this.deps.desktopStore.getOrCreateDeviceId(),
              turns: [
                { source: 'user', text: trimmed || ATTACHMENT_ONLY_TEXT, at: now },
                { source: 'model', text: accumulatedText, at: replyAt },
              ],
            })
            .catch(() => undefined);
        }
        const savedAlready = await userMessageSaved;
        void backend
          .saveChatMessages(
            [
              savedAlready ? savedUserBase : userMessageWithImages,
              {
                id: assistantId,
                role: 'assistant',
                text: accumulatedText,
                source: 'text',
                at: replyAt,
                ...(attachedLinks.length > 0 ? { meta: { links: attachedLinks } } : {}),
              },
            ],
            deviceId,
          )
          .catch(() => undefined);
      }
    } catch (error) {
      tracker.failed();
      if (controller.signal.aborted) {
        this.deps.chatStore.update(assistantId, (entry) =>
          entry.kind === 'assistant' ? { ...entry, streaming: false } : entry,
        );
      } else {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.chatStore.update(assistantId, (entry) =>
          entry.kind === 'assistant'
            ? {
                ...entry,
                streaming: false,
                error: message,
              }
            : entry,
        );
      }
    } finally {
      if (this.streamAbort === controller) {
        this.streamAbort = null;
      }
      if (this.streamingEntryId === assistantId) {
        this.streamingEntryId = null;
      }
      this.emit();
    }
  }

  private async streamDirectGemini(
    apiKey: string,
    messages: ChatStreamMessage[],
    mode: ChatThinkingMode,
    _voiceInstruction: string,
    timeZone: string,
    onDelta: (delta: string, queries: string[]) => void,
    signal: AbortSignal,
    desktopContext?: DesktopContext,
    onOpen?: () => void,
  ): Promise<void> {
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    const desktopHint = formatDesktopContextHint(
      desktopContext ? { ...desktopContext, capabilities: [] } : undefined,
    );
    const primaryModel = 'gemini-helium';
    const fallbackModel = 'gemini-3.5-flash-lite';
    const thinkingLevel = mode === 'deep' ? 'high' : mode === 'fast' ? 'low' : 'medium';
    const timeContext = formatCurrentTimeContext({ now: new Date(), timeZone });
    const contents = messages.map((m) => {
      const parts: Array<Record<string, unknown>> = [];
      if (m.text.trim()) parts.push({ text: m.text });
      if (m.attachments) {
        for (const att of m.attachments) {
          parts.push({
            inlineData: { mimeType: att.mimeType, data: att.dataBase64 },
          });
        }
      }
      return {
        role: m.role === 'model' ? 'model' : 'user',
        parts: parts.length > 0 ? parts : [{ text: '' }],
      };
    });

    const callModel = (model: string, withThinking: boolean) =>
      fetchImpl(
        `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [
                { text: [EEVEE_CHAT_SYSTEM_INSTRUCTION, timeContext, desktopHint].filter(Boolean).join('\n\n') },
              ],
            },
            contents,
            tools: [{ google_search: {} }],
            ...(withThinking ? { generationConfig: { thinkingConfig: { thinkingLevel } } } : {}),
          }),
          signal,
        },
      );

    let response = await callModel(primaryModel, true);
    if (!response.ok && (response.status === 400 || response.status === 404)) {
      response = await callModel(fallbackModel, false);
    }

    if (!response.ok || !response.body) {
      const errBody = await response.text().catch(() => '');
      throw new Error(errBody.slice(0, 300) || `Gemini request failed (${response.status})`);
    }

    onOpen?.();
    await readGeminiSseStream(response.body, onDelta);
  }

  async sendTask(input: {
    description: string;
    attachments?: ChatAttachment[];
    target?: 'cloud' | 'computer';
  }): Promise<void> {
    const description = input.description.trim();
    if (!description) return;

    const now = Date.now();
    const userEntry: UserChatEntry = {
      id: randomUUID(),
      kind: 'user',
      text: description,
      at: now,
      source: 'text',
      mode: 'task',
      ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    };
    this.deps.chatStore.append(userEntry);

    const cloudSignedIn = this.deps.desktopStore.getCloudSession() !== undefined;
    const cuaInstalled = this.deps.isCuaInstalled?.() ?? false;
    const resolvedTarget: 'cloud' | 'computer' =
      input.target ?? (cloudSignedIn ? 'cloud' : 'computer');
    const entryId = randomUUID();
    const placeholder: TaskChatEntry = {
      id: entryId,
      kind: 'task',
      taskId: '',
      description,
      target: resolvedTarget,
      status: 'provisioning',
      createdAt: now,
      updatedAt: now,
    };
    this.deps.chatStore.append(placeholder);
    this.emit();

    const backend = this.deps.getBackend();
    const runner = this.deps.getComputerTaskRunner?.();

    if (cloudSignedIn) {
      const deviceId = this.deps.desktopStore.getOrCreateDeviceId();
      const taskAttachments = input.attachments ?? [];
      if (typeof backend.saveChatMessages === 'function') {
        void (async () => {
          const uploaded =
            taskAttachments.length > 0
              ? await this.uploadAttachmentsToCloud(backend, userEntry.id, taskAttachments)
              : null;
          if (uploaded && uploaded.length > 0) {
            this.deps.chatStore.update(userEntry.id, (entry) =>
              entry.kind === 'user' ? { ...entry, images: uploaded } : entry,
            );
            this.emit();
          }
          await backend
            .saveChatMessages(
              [
                {
                  id: userEntry.id,
                  role: 'user',
                  text: description,
                  source: 'text',
                  at: now,
                  ...(uploaded && uploaded.length > 0
                    ? { meta: { images: uploaded } }
                    : taskAttachments.length > 0
                      ? { attachments: taskAttachments }
                      : {}),
                },
              ],
              deviceId,
            )
            .catch(() => undefined);
        })();
      }
      try {
        const created = await backend.createTask({
          description,
          target: resolvedTarget,
          ...(resolvedTarget === 'computer' ? { computerId: this.deps.desktopStore.getOrCreateDeviceId() } : {}),
          sessionId: 'desktop-chat',
        });
        this.deps.chatStore.update(entryId, (entry) =>
          entry.kind === 'task'
            ? {
                ...entry,
                taskId: created.taskId,
                target: created.target ?? resolvedTarget,
                status: mapTaskStatus(created.status),
                updatedAt: Date.now(),
              }
            : entry,
        );
        this.emit();
        if ((created.target ?? resolvedTarget) === 'computer') {
          runner?.triggerPollNow();
        }
        this.scheduleTaskPoll(entryId, created.taskId);
      } catch (error) {
        this.deps.chatStore.update(entryId, (entry) =>
          entry.kind === 'task'
            ? {
                ...entry,
                status: 'failed',
                error: error instanceof Error ? error.message : String(error),
                updatedAt: Date.now(),
                finishedAt: Date.now(),
              }
            : entry,
        );
        this.emit();
      }
      return;
    }

    // Local Cua Driver execution when signed out and a local Gemini API key is present.
    const localKey = this.deps.desktopStore.getApiKey().key?.trim();
    if (runner && cuaInstalled && localKey) {
      const localTaskId = `local-${randomUUID()}`;
      this.deps.chatStore.update(entryId, (entry) =>
        entry.kind === 'task'
          ? {
              ...entry,
              taskId: localTaskId,
              target: 'computer',
              status: 'running',
              updatedAt: Date.now(),
            }
          : entry,
      );
      this.emit();

      const progressLines: string[] = [];
      const result = await runner.runLocalTask(description, {
        taskId: localTaskId,
        onProgress: (progress) => {
          progressLines.push(progress.detail);
          this.deps.chatStore.update(entryId, (entry) =>
            entry.kind === 'task'
              ? {
                  ...entry,
                  output: progressLines.slice(-12).join('\n'),
                  updatedAt: Date.now(),
                }
              : entry,
          );
          this.emit();
        },
      });
      this.deps.chatStore.update(entryId, (entry) =>
        entry.kind === 'task'
          ? {
              ...entry,
              status: result.ok ? 'completed' : 'failed',
              output: result.ok ? result.summary : result.logs.join('\n'),
              ...(result.ok ? {} : { error: result.error ?? 'Desktop task failed.' }),
              updatedAt: Date.now(),
              finishedAt: Date.now(),
            }
          : entry,
      );
      this.emit();
      return;
    }

    // Local sidecar fallback when not signed into cloud.
    try {
      const result = await backend.callTool({
        callId: randomUUID(),
        toolName: 'delegate_task',
        toolInput: { task: description },
        sessionId: 'desktop-chat',
      });
      if (result.status === 'error') {
        this.deps.chatStore.update(entryId, (entry) =>
          entry.kind === 'task'
            ? {
                ...entry,
                status: 'failed',
                error: typeof result.error === 'string' ? result.error : JSON.stringify(result.error ?? 'Task failed'),
                updatedAt: Date.now(),
                finishedAt: Date.now(),
              }
            : entry,
        );
      } else {
        const outputText =
          typeof result.output === 'string' ? result.output : JSON.stringify(result.output ?? { status: result.status }, null, 2);
        this.deps.chatStore.update(entryId, (entry) =>
          entry.kind === 'task'
            ? {
                ...entry,
                status: 'completed',
                output: outputText,
                updatedAt: Date.now(),
                finishedAt: Date.now(),
              }
            : entry,
        );
      }
    } catch (error) {
      this.deps.chatStore.update(entryId, (entry) =>
        entry.kind === 'task'
          ? {
              ...entry,
              status: 'failed',
              error: `Sign in to Eevee Cloud or start the local sidecar to run tasks. (${error instanceof Error ? error.message : String(error)})`,
              updatedAt: Date.now(),
              finishedAt: Date.now(),
            }
          : entry,
      );
    }
    this.emit();
  }

  private scheduleTaskPoll(entryId: string, taskId: string): void {
    if (this.disposed || !taskId) return;
    const existing = this.taskTimers.get(taskId);
    if (existing !== undefined) clearTimeout(existing);

    const intervalMs = this.deps.taskPollIntervalMs ?? TASK_POLL_INTERVAL_MS;
    const timer = setTimeout(async () => {
      if (this.disposed) return;
      try {
        const { task } = await this.deps.getBackend().getTask(taskId);
        this.applyTaskRecord(entryId, task);
        const status = mapTaskStatus(task.status);
        if (TERMINAL_TASK_STATUSES.has(status)) {
          this.taskTimers.delete(taskId);
          this.emit();
          return;
        }
        this.emit();
      } catch {
        // Keep polling on transient network blips.
      }
      this.scheduleTaskPoll(entryId, taskId);
    }, intervalMs);
    timer.unref?.();
    this.taskTimers.set(taskId, timer);
  }

  private applyTaskRecord(entryId: string, task: CloudTaskRecord): void {
    const status = mapTaskStatus(task.status);
    this.deps.chatStore.update(entryId, (entry) => {
      if (entry.kind !== 'task') return entry;
      return {
        ...entry,
        status,
        ...(task.title ? { title: task.title } : {}),
        ...(task.stdout !== null && task.stdout !== undefined ? { output: task.stdout } : {}),
        ...(task.stderr !== null && task.stderr !== undefined ? { stderr: task.stderr } : {}),
        ...(task.error !== null && task.error !== undefined ? { error: task.error } : {}),
        updatedAt: task.updatedAt ?? Date.now(),
        ...(task.finishedAt !== null && task.finishedAt !== undefined
          ? { finishedAt: task.finishedAt }
          : TERMINAL_TASK_STATUSES.has(status)
            ? { finishedAt: Date.now() }
            : {}),
      };
    });
  }

  async cancelTask(entryId: string): Promise<void> {
    const current = this.deps.chatStore.getById(entryId);
    if (!current || current.kind !== 'task') return;

    const timer = this.taskTimers.get(current.taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.taskTimers.delete(current.taskId);
    }

    if (current.taskId) {
      this.deps.getComputerTaskRunner?.()?.cancelTask(current.taskId);
    }

    if (current.taskId && this.deps.desktopStore.getCloudSession() !== undefined) {
      await this.deps.getBackend().cancelTask(current.taskId).catch(() => undefined);
    }

    this.deps.chatStore.update(entryId, (entry) =>
      entry.kind === 'task'
        ? {
            ...entry,
            status: 'cancelled',
            updatedAt: Date.now(),
            finishedAt: Date.now(),
          }
        : entry,
    );
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.stopCloudSync();
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = null;
    }
    for (const timer of this.taskTimers.values()) clearTimeout(timer);
    this.taskTimers.clear();
  }
}

function hasSsePayload(parsed: ParsedSseResult): boolean {
  return (
    parsed.textDelta.length > 0 ||
    parsed.searchQueries.length > 0 ||
    parsed.startedTasks.length > 0 ||
    parsed.links.length > 0 ||
    parsed.clientActions.length > 0
  );
}

export async function readGeminiSseStream(
  body: ReadableStream<Uint8Array>,
  onDelta: (
    delta: string,
    queries: string[],
    startedTasks?: StartedTaskPayload[],
    clientActions?: DesktopClientAction[],
    links?: ChatLinkAttachment[],
  ) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseGeminiSseChunk(buffer);
      buffer = parsed.remainder;
      if (parsed.errorMessage) {
        throw new Error(parsed.errorMessage);
      }
      if (hasSsePayload(parsed)) {
        onDelta(parsed.textDelta, parsed.searchQueries, parsed.startedTasks, parsed.clientActions, parsed.links);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const parsed = parseGeminiSseChunk(`${buffer}\n`);
      if (parsed.errorMessage) {
        throw new Error(parsed.errorMessage);
      }
      if (hasSsePayload(parsed)) {
        onDelta(parsed.textDelta, parsed.searchQueries, parsed.startedTasks, parsed.clientActions, parsed.links);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
