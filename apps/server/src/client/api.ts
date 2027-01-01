import {
  parseChatLinks,
  parseDesktopClientActions,
  parseReplyTo,
  type ActiveChatTurn,
  type BillingSummary,
  type ChatFileAttachment,
  type ChatLinkAttachment,
  type DesktopClientAction,
  type DesktopContext,
  type DiscoveredTv,
  type InputRequestView,
  type ManagedMachineSummary,
  type McpConnectRequestView,
  type ReplyTo,
  type TaskArtifact,
  type TaskArtifactSummary,
  type TaskPauseKind,
  type TaskStep,
  type TaskUpdateItem,
  type TaskUsage,
} from '@eevee/shared';

export type {
  ActiveChatTurn,
  BillingSummary,
  ChatFileAttachment,
  ChatLinkAttachment,
  DiscoveredTv,
  InputRequestView,
  ManagedMachineSummary,
  McpConnectRequestView,
  TaskArtifact,
  TaskArtifactSummary,
  TaskPauseKind,
  TaskStep,
  TaskUpdateItem,
  TaskUsage,
};

export interface SessionUser {
  id?: string;
  email: string;
  name: string;
  image?: string | null;
}

export interface HostedProviders {
  gemini: boolean;
  openai: boolean;
}

export interface BootstrapPayload {
  user: SessionUser;
  messages: SyncedChatMessage[];
  hasMoreMessages: boolean;
  activeTurn?: ActiveChatTurn | null;
  tasks: CloudTaskSummary[];
  inputs: InputRequestView[];
  mcpConnections?: McpConnection[];
  billing?: BillingSummary | null;
  hostedProviders?: HostedProviders;
}

export interface AntigravityStatus {
  connected: boolean;
  state?: 'signing_in' | 'connected' | 'error' | string;
  url?: string;
  error?: string;
  models?: Array<{ model: string; name?: string }>;
}

export interface ChatGptStatus {
  connected: boolean;
  email?: string;
  name?: string;
  scope?: string;
  expiresAt?: number;
  models?: Array<{ id: string; name: string }>;
  webCallbackConfigured?: boolean;
}

export interface CodexStatus {
  connected: boolean;
  state?: 'signed_out' | 'installing' | 'signing_in' | 'connected' | 'failed';
  verificationUrl?: string;
  userCode?: string;
  error?: string;
}

export interface ClaudeStatus {
  connected: boolean;
}

export interface BoatStatus {
  connected: boolean;
  oauthConfigured: boolean;
  lastFailure?: { reason: string } | null;
  revoked?: { reason: string } | null;
}

export interface OnePasswordStatus {
  connected: boolean;
  oauthConfigured: boolean;
  mode: 'agentic_autofill' | 'service_account' | null;
  hasIntegrationKey?: boolean;
  lastFailure?: { at: number; reason: string } | null;
  revoked?: { at: number; reason: string } | null;
}

export interface AudioOutputOption {
  id: string;
  label: string;
}

export interface DeviceSettings {
  soundEffects: boolean;
  audioOutputId?: string;
  audioOutputLabel?: string;
  availableOutputs?: AudioOutputOption[];
  audioAlias?: string;
  tvIp?: string;
  tvMac?: string;
  tvUdn?: string;
  tvPaired?: boolean;
  discoveredTvs?: DiscoveredTv[];
  localBridgePort?: number;
}

export interface ProactiveSettings {
  enabled: boolean;
  maxDailyAlerts: number;
  quietHoursStart: number;
  quietHoursEnd: number;
  pollIntervalMinutes: number;
  disabledConnectionIds: string[];
}

export interface ProactiveWatchSummary {
  id: string;
  kind: string;
  title: string;
  details: string;
  dueAt: number;
  repeatEveryHours: number | null;
  expiresAt: number | null;
}

export interface ProactiveStatus {
  enabled: boolean;
  nextCheckAt: number | null;
  lastCheckAt: number | null;
  sentToday: number;
  maxDailyAlerts: number;
  watchedSources: number;
  activeWatches?: ProactiveWatchSummary[];
}

export interface AccountSettings {
  model: 'gemini-live-duplex-1' | 'gemini-live-1' | 'gpt-live-1.2' | 'gpt-live-1' | 'gpt-realtime';
  voice: string;
  thinkingLevel: 'low' | 'medium' | 'high';
  idleTimeoutMs: number;
  chatEngine?: 'auto' | 'chatgpt' | 'gemini';
  taskEngine?: 'auto' | 'eevee';
  chatgptModel?: string;
  eeveeModel?: string;
  proactive?: ProactiveSettings;
}

export interface Computer {
  id: string;
  name: string;
  platform?: string;
  capabilities?: string[];
  lastSeenAt: number;
  kind?: 'computer' | 'tv' | 'mobile';
  settings?: DeviceSettings;
}

export interface SecretItem {
  name: string;
}

export type MemoryItemKind = 'fact' | 'habit' | 'episode' | 'preference' | 'thread';

export interface MemoryProfile {
  userId: string;
  enabled: boolean;
  summary: string;
  revision: number;
  lastConsolidatedAt: number | null;
  updatedAt: number;
}

export interface MemoryItem {
  id: string;
  userId: string;
  kind: MemoryItemKind;
  text: string;
  salience: number;
  mentionCount: number;
  status: 'active' | 'superseded' | 'archived';
  supersededBy: string | null;
  source: 'auto' | 'explicit' | 'user_edit';
  sourceDeviceId: string | null;
  lastReinforcedAt: number;
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type McpAuthMode = 'auto' | 'oauth' | 'token' | 'none';
export type McpConnectionState =
  | 'disconnected'
  | 'connected'
  | 'auth_required'
  | 'authorizing'
  | 'error';

export interface McpDiscoveredTool {
  name: string;
  qualifiedName: string;
  description: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  enabled: boolean;
}

export interface McpOAuthStatus {
  authenticated: boolean;
  hasRefreshToken: boolean;
  expiresAt?: string;
  scope?: string;
  issuer?: string;
  clientRegistered: boolean;
  required?: boolean;
}

export interface McpConnection {
  id: string;
  name: string;
  url: string;
  transport: 'http' | 'sse';
  authMode: McpAuthMode;
  authHeaderName?: string;
  oauthClientId?: string;
  oauthScopes?: string;
  enabled: boolean;
  state: McpConnectionState;
  error?: string;
  serverInfo?: { name?: string; version?: string };
  tools: McpDiscoveredTool[];
  disabledTools: string[];
  oauthStatus: McpOAuthStatus;
  secretConfigured: boolean;
  lastConnectedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  kind: 'image' | 'screen';
}

export interface ChatImageAttachment {
  id: string;
  title: string;
  mimeType?: string;
  url?: string;
  taskId?: string;
  artifactId?: string;
  /** An image a person sent, stored at `/v1/chat/attachments/:id`. */
  attachmentId?: string;
}

export interface SyncedChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'call';
  text: string;
  source?: 'text' | 'voice' | 'proactive';
  error?: string;
  meta?: {
    alertId?: string;
    urgency?: 'critical' | 'timely' | 'fyi';
    category?: string;
    title?: string;
    dismissed?: boolean;
    mcpRequest?: McpConnectRequestView;
    images?: ChatImageAttachment[];
    files?: ChatFileAttachment[];
    links?: ChatLinkAttachment[];
    replyTo?: ReplyTo;
  };
  at: number;
}

export interface StartedTaskMeta {
  taskId: string;
  title?: string;
  description: string;
  target: 'cloud' | 'computer';
  status: string;
}

export interface CloudTaskSummary {
  id: string;
  sessionId?: string;
  title?: string | null;
  description: string;
  status: string;
  target: 'cloud' | 'computer' | 'boat';
  model?: string | null;
  runner?: string | null;
  result?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: string | null;
  steps?: TaskStep[];
  toolsUsed?: string[];
  artifacts?: TaskArtifactSummary[];
  pauseKind?: TaskPauseKind | null;
  pauseMessage?: string | null;
  pauseInputRequestId?: string | null;
  pausedAt?: number | null;
  resumeCount?: number;
  updates?: TaskUpdateItem[];
  inputs?: InputRequestView[];
  durationMs?: number | null;
  usage?: TaskUsage | null;
  createdAt: number;
  startedAt?: number | null;
  updatedAt?: number | null;
  finishedAt?: number | null;
}

export const DEFAULT_DESKTOP_API_ORIGIN = 'https://eevee.work';

interface DesktopApiBridge {
  apiFetch?: (
    path: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ) => Promise<{ ok: boolean; status: number; bodyText: string }>;
  openExternal?: (url: string) => Promise<void>;
  bootstrap?: () => Promise<{ settings?: { backendUrl?: string } }>;
  onSettingsChanged?: (handler: (settings: { backendUrl?: string }) => void) => () => void;
}

function getDesktopApiBridge(): DesktopApiBridge | undefined {
  return typeof window !== 'undefined'
    ? (window as unknown as { granola?: DesktopApiBridge }).granola
    : undefined;
}

export function isDesktopApp(): boolean {
  return getDesktopApiBridge()?.apiFetch !== undefined;
}

let desktopApiOrigin: string | null = null;
let desktopOriginInitialized = false;
const apiOriginListeners = new Set<() => void>();

function normalizeApiOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function notifyApiOriginListeners(): void {
  for (const listener of apiOriginListeners) listener();
}

export function setDesktopApiOrigin(rawUrl: string | undefined): void {
  const next = normalizeApiOrigin(rawUrl);
  if (!next || next === desktopApiOrigin) return;
  desktopApiOrigin = next;
  notifyApiOriginListeners();
}

function ensureDesktopApiOrigin(): void {
  if (desktopOriginInitialized || typeof window === 'undefined') return;
  const bridge = getDesktopApiBridge();
  if (!bridge?.apiFetch) return;
  desktopOriginInitialized = true;
  bridge.bootstrap?.()
    .then((boot) => setDesktopApiOrigin(boot?.settings?.backendUrl))
    .catch(() => {});
  bridge.onSettingsChanged?.((settings) => {
    setDesktopApiOrigin(settings?.backendUrl);
  });
}

function currentProtocol(): string {
  return typeof window !== 'undefined' ? (window.location?.protocol ?? '') : '';
}

/**
 * Origin to prepend to server-relative public asset paths such as `/v1/favicon/:host`.
 * On web, returns `''` so relative paths resolve against the current origin.
 * On desktop (where the bundled UI loads from `file://` or a local Vite server),
 * resolves against the desktop's configured `backendUrl` so icons never request `file:///v1/...`.
 */
export function getApiOrigin(): string {
  const protocol = currentProtocol();
  if (!isDesktopApp()) {
    return protocol === 'file:' ? DEFAULT_DESKTOP_API_ORIGIN : '';
  }
  ensureDesktopApiOrigin();
  if (desktopApiOrigin) return desktopApiOrigin;
  if (protocol === 'http:' || protocol === 'https:') return '';
  return DEFAULT_DESKTOP_API_ORIGIN;
}

export function subscribeApiOrigin(listener: () => void): () => void {
  apiOriginListeners.add(listener);
  if (isDesktopApp()) ensureDesktopApiOrigin();
  return () => {
    apiOriginListeners.delete(listener);
  };
}

export function resolveApiUrl(path: string, origin = getApiOrigin()): string {
  if (!path.startsWith('/')) return path;
  return origin ? `${origin}${path}` : path;
}

export function resetDesktopApiOriginForTest(): void {
  desktopApiOrigin = null;
  desktopOriginInitialized = false;
  apiOriginListeners.clear();
}

/** Opens an external http(s) URL in the system browser on desktop, or a new tab on web. */
export function openExternalUrl(url: string): void {
  const desktopBridge = getDesktopApiBridge();
  if (desktopBridge?.openExternal) {
    void desktopBridge.openExternal(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * Navigates to an OAuth authorization URL. On desktop (Electron/Tauri), opens
 * in the user's system browser so the app window isn't navigated away; on web,
 * redirects the current tab as usual.
 */
export function openOAuthUrl(url: string): void {
  const desktopBridge = getDesktopApiBridge();
  if (desktopBridge?.openExternal) {
    void desktopBridge.openExternal(url);
    return;
  }
  window.location.href = url;
}

export class ApiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function api<T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<T> {
  const desktopBridge = getDesktopApiBridge();
  if (desktopBridge?.apiFetch && path.startsWith('/')) {
    const headers: Record<string, string> = {};
    if (init.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key] = value;
      });
    }
    const body = typeof init.body === 'string' ? init.body : undefined;
    const res = await desktopBridge.apiFetch(path, {
      ...(init.method ? { method: init.method } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
    let data: Record<string, unknown> = {};
    try {
      data = res.bodyText.trim() ? (JSON.parse(res.bodyText) as Record<string, unknown>) : {};
    } catch {
      data = {};
    }
    if (!res.ok) {
      const message =
        (typeof data.message === 'string' && data.message) ||
        (typeof data.error === 'string' && data.error) ||
        `Request failed (${res.status})`;
      throw new ApiHttpError(message, res.status);
    }
    return data as T;
  }

  const res = await fetch(path, {
    credentials: 'include',
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message =
      (typeof data.message === 'string' && data.message) ||
      (typeof data.error === 'string' && data.error) ||
      `Request failed (${res.status})`;
    throw new ApiHttpError(message, res.status);
  }
  return data as T;
}

export interface DurableChatSendResponse {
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

export async function sendDurableChatMessage(
  input: {
    id: string;
    text: string;
    at: number;
    replyTo?: ReplyTo;
    images?: ChatImageAttachment[];
    attachments?: Array<{ name?: string; mimeType: string; dataBase64: string }>;
    mode?: 'auto' | 'fast' | 'deep';
    timeZone?: string;
    desktopContext?: DesktopContext;
  },
  deviceId?: string,
): Promise<DurableChatSendResponse> {
  return api<DurableChatSendResponse>('/v1/chat/send', {
    method: 'POST',
    headers: {
      ...(deviceId ? { 'x-eevee-device-id': deviceId } : {}),
    },
    body: JSON.stringify({
      ...input,
      timeZone: input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
  });
}

export function parseGeminiSseChunk(buffer: string): {
  textDelta: string;
  startedTasks: StartedTaskMeta[];
  inputRequests: InputRequestView[];
  mcpRequests: McpConnectRequestView[];
  links: ChatLinkAttachment[];
  replyTo?: ReplyTo;
  clientActions: DesktopClientAction[];
  errorMessage?: string;
  remainder: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const remainder = lines.pop() ?? '';
  let textDelta = '';
  const startedTasks: StartedTaskMeta[] = [];
  const inputRequests: InputRequestView[] = [];
  const mcpRequests: McpConnectRequestView[] = [];
  const links: ChatLinkAttachment[] = [];
  let replyTo: ReplyTo | undefined;
  const clientActions: DesktopClientAction[] = [];
  let errorMessage: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;

    try {
      const parsed = JSON.parse(data) as {
        error?: unknown;
        message?: unknown;
        candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
        eeveeMeta?: {
          startedTasks?: Array<{
            taskId?: unknown;
            title?: unknown;
            description?: unknown;
            target?: unknown;
            status?: unknown;
          }>;
          inputRequests?: InputRequestView[];
          mcpRequests?: McpConnectRequestView[];
          links?: unknown;
          replyTo?: unknown;
          clientActions?: unknown;
        };
      };
      if (parsed.error) {
        const msg =
          typeof parsed.message === 'string' && parsed.message.trim()
            ? parsed.message.trim()
            : typeof parsed.error === 'string' && parsed.error.trim()
              ? parsed.error.trim()
              : 'Chat stream failed.';
        errorMessage = msg;
      }
      const parts = parsed.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (typeof part?.text === 'string' && part.text.length > 0) {
            textDelta += part.text;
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
      const reqs = parsed.eeveeMeta?.inputRequests;
      if (Array.isArray(reqs)) {
        for (const r of reqs) {
          if (r && typeof r.id === 'string' && typeof r.title === 'string') {
            inputRequests.push(r);
          }
        }
      }
      const mcpReqs = parsed.eeveeMeta?.mcpRequests;
      if (Array.isArray(mcpReqs)) {
        for (const r of mcpReqs) {
          if (r && typeof r.id === 'string' && typeof r.name === 'string' && typeof r.url === 'string') {
            mcpRequests.push(r);
          }
        }
      }
      links.push(...parseChatLinks(parsed.eeveeMeta?.links));
      const parsedReplyTo = parseReplyTo(parsed.eeveeMeta?.replyTo);
      if (parsedReplyTo) replyTo = parsedReplyTo;
      clientActions.push(...parseDesktopClientActions(parsed.eeveeMeta?.clientActions));
    } catch {
      // Ignore malformed chunk
    }
  }

  return {
    textDelta,
    startedTasks,
    inputRequests,
    mcpRequests,
    links,
    ...(replyTo ? { replyTo } : {}),
    clientActions,
    ...(errorMessage ? { errorMessage } : {}),
    remainder,
  };
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Uploads one chat image directly to the server bucket and returns its attachment metadata. */
export async function uploadChatAttachment(
  attachment: ChatAttachment,
  messageId?: string,
): Promise<ChatImageAttachment> {
  const params = new URLSearchParams();
  if (attachment.name) params.set('name', attachment.name);
  if (messageId) params.set('messageId', messageId);
  const path = `/v1/chat/attachments?${params.toString()}`;
  const bytes = decodeBase64ToBytes(attachment.dataBase64);
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': attachment.mimeType || 'image/jpeg' },
    body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  });
  const data = (await res.json().catch(() => ({}))) as {
    attachment?: ChatImageAttachment;
    message?: string;
    error?: string;
  };
  if (!res.ok || !data.attachment?.attachmentId) {
    throw new Error(data.message || data.error || `Upload failed (${res.status})`);
  }
  return data.attachment;
}

export async function streamWebChat(
  input: {
    messages: Array<{
      id?: string;
      role: 'user' | 'model';
      text: string;
      replyTo?: ReplyTo;
      attachmentIds?: string[];
      attachments?: Array<{ mimeType: string; dataBase64: string }>;
    }>;
    mode?: 'auto' | 'fast' | 'deep';
    timeZone?: string;
    turnId?: string;
    desktopContext?: DesktopContext;
  },
  onDelta: (
    delta: string,
    meta?: {
      startedTasks: StartedTaskMeta[];
      inputRequests: InputRequestView[];
      mcpRequests: McpConnectRequestView[];
      links: ChatLinkAttachment[];
      replyTo?: ReplyTo;
      clientActions: DesktopClientAction[];
    },
  ) => void,
  signal?: AbortSignal,
  /** Eevee has the message and started on the answer. */
  onOpen?: () => void,
): Promise<void> {
  const lastUserId = [...input.messages]
    .reverse()
    .find((m) => m.role === 'user' && typeof m.id === 'string' && m.id.trim())?.id;
  const turnId = input.turnId?.trim() || lastUserId || crypto.randomUUID();
  const res = await fetch('/v1/chat/stream', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      'x-idempotency-key': turnId,
    },
    body: JSON.stringify({
      messages: input.messages,
      mode: input.mode ?? 'auto',
      timeZone: input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      turnId,
      ...(input.desktopContext ? { desktopContext: input.desktopContext } : {}),
    }),
    signal,
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    let msg = text.slice(0, 300) || `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { message?: string; error?: string };
      if (typeof parsed.message === 'string' && parsed.message) msg = parsed.message;
      else if (typeof parsed.error === 'string' && parsed.error) msg = parsed.error;
    } catch {
      // Keep raw text
    }
    throw new Error(msg);
  }

  onOpen?.();
  const reader = res.body.getReader();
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
      const hasMeta =
        parsed.startedTasks.length > 0 ||
        parsed.inputRequests.length > 0 ||
        parsed.mcpRequests.length > 0 ||
        parsed.links.length > 0 ||
        Boolean(parsed.replyTo) ||
        parsed.clientActions.length > 0;
      if (parsed.textDelta || hasMeta) {
        onDelta(
          parsed.textDelta,
          hasMeta
            ? {
                startedTasks: parsed.startedTasks,
                inputRequests: parsed.inputRequests,
                mcpRequests: parsed.mcpRequests,
                links: parsed.links,
                ...(parsed.replyTo ? { replyTo: parsed.replyTo } : {}),
                clientActions: parsed.clientActions,
              }
            : undefined,
        );
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const parsed = parseGeminiSseChunk(`${buffer}\n`);
      if (parsed.errorMessage) {
        throw new Error(parsed.errorMessage);
      }
      const hasMeta =
        parsed.startedTasks.length > 0 ||
        parsed.inputRequests.length > 0 ||
        parsed.mcpRequests.length > 0 ||
        parsed.links.length > 0 ||
        Boolean(parsed.replyTo) ||
        parsed.clientActions.length > 0;
      if (parsed.textDelta || hasMeta) {
        onDelta(
          parsed.textDelta,
          hasMeta
            ? {
                startedTasks: parsed.startedTasks,
                inputRequests: parsed.inputRequests,
                mcpRequests: parsed.mcpRequests,
                links: parsed.links,
                ...(parsed.replyTo ? { replyTo: parsed.replyTo } : {}),
                clientActions: parsed.clientActions,
              }
            : undefined,
        );
      }
    }
  } finally {
    reader.releaseLock();
  }
}
