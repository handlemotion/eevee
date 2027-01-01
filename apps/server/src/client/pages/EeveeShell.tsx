import { IconCall } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCall';
import { IconMicrophone } from '@central-icons-react/round-filled-radius-2-stroke-2/IconMicrophone';
import { IconMicrophoneOff } from '@central-icons-react/round-filled-radius-2-stroke-2/IconMicrophoneOff';
import { IconArrowDown } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowDown';
import { IconArrowLeft } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowLeft';
import { IconArrowRotateClockwise } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowRotateClockwise';
import { Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import {
  ATTACHMENT_ONLY_TEXT,
  formatDuration,
  formatSessionDivider,
  isReplyHidden,
  isRetryableTransportError,
  LEGACY_VOICE_CALL_GAP_MS,
  outboxRetryDelayMs,
  parseDesktopClientActions,
  receiptForLatest,
  SESSION_GAP_MS,
  messageCopyText,
  replyConnectorMode,
  replyCountByRoot,
  taskHasScreen,
  toReplyTo,
  trackReceipt,
  type ActiveChatTurn,
  type ChatReceipt,
  type OutboxChatMessage,
  type OutboxItem,
  type ReceiptTracker,
  type ConfirmationRequest,
  type ReplyTo,
  type InputRequestView,
  type McpConnectRequestView,
  type TaskArtifactSummary,
  type TaskPauseKind,
  type TaskStep,
  type TaskUpdateItem,
  type TaskUsage,
} from '@eevee/shared';
import {
  api,
  openOAuthUrl,
  sendDurableChatMessage,
  uploadChatAttachment,
  type BillingSummary,
  type BootstrapPayload,
  type ChatAttachment,
  type ChatImageAttachment,
  type CloudTaskSummary,
  type McpConnection,
  type SessionUser,
  type SyncedChatMessage,
} from '../api.js';
import {
  AssistantBubble,
  CallBubble,
  TaskBubble,
  UserBubble,
  type AssistantBubbleEntry,
  type MessageHoldHandler,
  type UserBubbleEntry,
} from '../components/ChatBubbles.js';
import { ComposerCard } from '../components/ComposerCard.js';
import { ImageDropZone } from '../components/ImageDropZone.js';
import { MessageMenu } from '../components/MessageMenu.js';
import { ReplyThreadOverlay, type ActiveReplyThread } from '../components/ReplyThreadOverlay.js';
import { ScrollToBottomButton } from '../components/ScrollToBottomButton.js';
import { MAX_CHAT_IMAGES, readChatImages } from '../lib/chat-images.js';
import { ChatSlide } from '../lib/chat-slide.js';
import { loadWebOutbox, saveWebOutbox } from '../lib/chat-outbox.js';
import { markMcpVerified, MCP_CONNECTIONS_UPDATED_EVENT, publishMcpConnections } from '../lib/mcp-events.js';
import { InputRequestCard } from '../components/InputRequestCard.js';
import { McpConnectCard } from '../components/McpConnectCard.js';
import { MiniOrb } from '../components/MiniOrb.js';
import { PausedTaskCard } from '../components/PausedTaskCard.js';
import { Button } from '../components/Primitives.js';
import { CHAT_CARD_SURFACE_CLASS, CHAT_CARD_WIDTH_CLASS, SmoothHeight } from '../components/SmoothHeight.js';
import { notify } from '../components/Toast.js';
import { controlLocalTv, getLocalBridgeStatus, type LocalBridgeStatus } from '../local-tv.js';
import { startWebVoiceCall, type WebVoiceCallHandle } from '../lib/web-voice-call.js';
import { startMobileDeviceHeartbeat } from '../lib/mobile-device.js';
import { voiceErrorReason } from '../lib/voice-error.js';
import { AppNav, SectionTabs, type AppNavSection } from '../components/AppNav.js';
import type { SettingsTab } from './SettingsPage.js';

const loadSettingsPage = () => import('./SettingsPage.js');
const loadTaskPreviewModal = () => import('../components/TaskPreviewModal.js');

const SettingsPage = lazy(() => loadSettingsPage().then((m) => ({ default: m.SettingsPage })));
const TaskPreviewModal = lazy(() =>
  loadTaskPreviewModal().then((m) => ({ default: m.TaskPreviewModal })),
);

type TaskStatus = 'queued' | 'provisioning' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

interface UserChatEntry {
  id: string;
  kind: 'user';
  text: string;
  at: number;
  source?: 'text' | 'voice';
  attachments?: ChatAttachment[];
  images?: ChatImageAttachment[];
  replyTo?: ReplyTo;
}

interface AssistantChatEntry {
  id: string;
  kind: 'assistant';
  text: string;
  at: number;
  source?: 'text' | 'voice' | 'proactive';
  meta?: SyncedChatMessage['meta'];
  replyTo?: ReplyTo;
  streaming?: boolean;
  error?: string;
}

interface TaskChatEntry {
  id: string;
  kind: 'task';
  taskId: string;
  title?: string;
  description: string;
  target: 'cloud' | 'computer' | 'boat';
  status: TaskStatus;
  model?: string;
  result?: string;
  output?: string;
  stderr?: string;
  error?: string;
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
  durationMs?: number;
  usage?: TaskUsage;
  createdAt: number;
  startedAt?: number;
  updatedAt: number;
  finishedAt?: number;
}

interface CallTranscriptTurn {
  source: 'user' | 'model';
  text: string;
  at: number;
}

interface CallChatEntry {
  id: string;
  kind: 'call';
  startedAt: number;
  endedAt?: number;
  status: 'active' | 'ended';
  summary?: string;
  turns: CallTranscriptTurn[];
  /** Legacy voice turn ids collapsed into this virtual call card, if any. */
  legacyIds?: string[];
  /** Count of consecutive ended calls merged into a single indicator row. */
  callCount?: number;
  /** Combined duration in ms when multiple consecutive ended calls are merged. */
  totalDurationMs?: number;
}

type AnyChatEntry =
  | UserChatEntry
  | AssistantChatEntry
  | TaskChatEntry
  | CallChatEntry
  | { id: string; kind: 'divider'; at: number };

interface DesktopChatSnapshot {
  entries: AnyChatEntry[];
  streamingEntryId: string | null;
  /** Sent and Read for the newest message. */
  receipt?: ChatReceipt;
  activeTaskIds: string[];
  voicePhase: 'idle' | 'connecting' | 'live' | 'error';
  voiceMuted: boolean;
  /** Desktop only: why the last call failed. */
  voiceError?: { message: string; at: number };
}

type DesktopUpdateStatus =
  | { phase: 'idle'; currentVersion: string }
  | { phase: 'checking'; currentVersion: string }
  | { phase: 'up-to-date'; currentVersion: string; checkedAt: number }
  | { phase: 'available'; currentVersion: string; version: string; releaseUrl: string; canAutoInstall: boolean }
  | { phase: 'downloading'; currentVersion: string; version: string; percent: number; releaseUrl: string }
  | { phase: 'installing'; currentVersion: string; version: string; releaseUrl: string }
  | { phase: 'downloaded'; currentVersion: string; version: string; releaseUrl: string }
  | { phase: 'error'; currentVersion: string; message: string; releaseUrl: string };

interface DesktopBridge {
  bootstrap(): Promise<{
    user?: { name: string; email: string } | null;
    platform?: string;
    updateStatus?: DesktopUpdateStatus;
    supportsChatReply?: boolean;
  }>;
  getChatState(): Promise<DesktopChatSnapshot>;
  sendChatPrompt(input: {
    text: string;
    mode: 'chat' | 'task';
    thinking: 'auto' | 'fast' | 'deep';
    attachments?: ChatAttachment[];
    replyTo?: ReplyTo;
  }): Promise<void>;
  cancelChatTask(entryId: string): Promise<void>;
  deleteChatEntry?(entryId: string): Promise<void>;
  pickImageAttachments(): Promise<ChatAttachment[]>;
  openExternal(url: string): Promise<void>;
  toggleTalk(): void;
  toggleMute(): void;
  decide(confirmationId: string, decision: 'approved' | 'denied'): Promise<{ executed: boolean }>;
  installOrOpenUpdate?(): Promise<void>;
  signInCloud?(provider?: 'apple' | 'google' | 'github'): Promise<{ ok: boolean; error?: string }>;
  signOutCloud?(): Promise<void>;
  onChatUpdated(handler: (state: DesktopChatSnapshot) => void): () => void;
  onComposerFocus(handler: (opts?: { expandHistory?: boolean }) => void): () => void;
  onChatDraft(handler: (draft: { text: string; attachments: ChatAttachment[] }) => void): () => void;
  onConfirmation(handler: (request: ConfirmationRequest) => void): () => void;
  onApiKeyChanged(handler: () => void): () => void;
  onUpdateStatus?(handler: (status: DesktopUpdateStatus) => void): () => void;
  onOpenSettings?(handler: (tab?: SettingsTab) => void): () => void;
}

type ActiveSection = 'chat' | SettingsTab;

function getDesktopBridge(): DesktopBridge | undefined {
  return (window as unknown as { granola?: DesktopBridge }).granola;
}

function isDevCallPreview(): boolean {
  const isDev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;
  if (!isDev || typeof window === 'undefined') return false;
  const raw = new URLSearchParams(window.location.search).get('dev_call');
  return raw === '1' || raw === 'true';
}

function getInitialSection(): ActiveSection {
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/connections') return 'connections';
  if (path === '/vault') return 'vault';
  if (path === '/memory') return 'general';
  if (path === '/settings') return 'general';

  const params = new URLSearchParams(window.location.search);
  if (params.get('mcp_from') === 'chat') {
    return 'chat';
  }
  const tab = params.get('tab');
  if (tab === 'connections' || tab === 'vault' || tab === 'general') {
    return tab;
  }
  if (
    params.has('mcp_connected') ||
    params.has('mcp_error') ||
    params.has('onepassword_connected') ||
    params.has('onepassword_error')
  ) {
    return 'connections';
  }
  if (params.has('device')) {
    return 'general';
  }
  return 'chat';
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

function mapCloudTaskSummary(t: CloudTaskSummary): TaskChatEntry {
  return {
    id: `task-${t.id}`,
    kind: 'task',
    taskId: t.id,
    ...(t.title ? { title: t.title } : {}),
    description: t.description,
    target: t.target,
    status: mapTaskStatus(t.status),
    ...(t.model ? { model: t.model } : {}),
    ...(t.result ? { result: t.result } : {}),
    ...(t.stdout ? { output: t.stdout } : {}),
    ...(t.stderr ? { stderr: t.stderr } : {}),
    ...(t.error ? { error: t.error } : {}),
    ...(t.steps && t.steps.length > 0 ? { steps: t.steps } : {}),
    ...(t.toolsUsed && t.toolsUsed.length > 0 ? { toolsUsed: t.toolsUsed } : {}),
    ...(t.artifacts && t.artifacts.length > 0 ? { artifacts: t.artifacts } : {}),
    ...(t.pauseKind !== undefined ? { pauseKind: t.pauseKind } : {}),
    ...(t.pauseMessage !== undefined ? { pauseMessage: t.pauseMessage } : {}),
    ...(t.pauseInputRequestId !== undefined ? { pauseInputRequestId: t.pauseInputRequestId } : {}),
    ...(t.pausedAt !== undefined ? { pausedAt: t.pausedAt } : {}),
    ...(typeof t.resumeCount === 'number' ? { resumeCount: t.resumeCount } : {}),
    ...(t.updates && t.updates.length > 0 ? { updates: t.updates } : {}),
    ...(t.inputs && t.inputs.length > 0 ? { inputs: t.inputs } : {}),
    ...(typeof t.durationMs === 'number' ? { durationMs: t.durationMs } : {}),
    ...(t.usage ? { usage: t.usage } : {}),
    createdAt: t.createdAt,
    ...(t.startedAt ? { startedAt: t.startedAt } : {}),
    updatedAt: t.updatedAt ?? t.createdAt,
    ...(t.finishedAt ? { finishedAt: t.finishedAt } : {}),
  };
}

function isTaskActive(status: TaskStatus): boolean {
  return status === 'queued' || status === 'provisioning' || status === 'running' || status === 'paused';
}

function timelineItemAt(item: TimelineItem): number {
  if (item.kind === 'call') return item.startedAt;
  if (item.kind === 'task') return item.createdAt;
  return item.at;
}

/**
 * The chat's edge fades follow how much of the thread is hidden past each edge: 0 at rest,
 * fully on after EDGE_FADE_RAMP_PX of scrolling, so they ease in instead of snapping on.
 * Written directly onto the fade overlays (not the chat parent) so scrolling never triggers
 * inherited CSS custom property style recalculation across the message tree.
 */
const EDGE_FADE_RAMP_PX = 16;
function updateEdgeFades(
  viewport: HTMLElement,
  topFadeEl: HTMLElement | null,
  bottomFadeEl: HTMLElement | null,
  last: { top: string; bottom: string; topEl?: HTMLElement | null; bottomEl?: HTMLElement | null },
) {
  const hiddenAbove = viewport.scrollTop;
  const hiddenBelow = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  const ramp = (px: number) => Math.min(1, Math.max(0, px / EDGE_FADE_RAMP_PX)).toFixed(2);
  const nextTop = ramp(hiddenAbove);
  const nextBottom = ramp(hiddenBelow);
  if (topFadeEl && (nextTop !== last.top || topFadeEl !== last.topEl)) {
    last.top = nextTop;
    last.topEl = topFadeEl;
    topFadeEl.style.setProperty('--top-fade', nextTop);
  }
  if (bottomFadeEl && (nextBottom !== last.bottom || bottomFadeEl !== last.bottomEl)) {
    last.bottom = nextBottom;
    last.bottomEl = bottomFadeEl;
    bottomFadeEl.style.setProperty('--bottom-fade', nextBottom);
  }
}

function updateTopFade(
  scrollTop: number,
  topFadeEl: HTMLElement | null,
  last: { top: string; topEl?: HTMLElement | null },
) {
  const nextTop = Math.min(1, Math.max(0, scrollTop / EDGE_FADE_RAMP_PX)).toFixed(2);
  if (topFadeEl && (nextTop !== last.top || topFadeEl !== last.topEl)) {
    last.top = nextTop;
    last.topEl = topFadeEl;
    topFadeEl.style.setProperty('--top-fade', nextTop);
  }
}

/** Two lightweight blur bands for the chat's top and bottom edges (see .chat-fade-layer). */
function FadeLayers() {
  return (
    <>
      <div className="chat-fade-layer" data-step={1} />
      <div className="chat-fade-layer" data-step={2} />
    </>
  );
}

function formatCallDuration(startedAt: number, endedAt?: number): string {
  return formatDuration((endedAt ?? Date.now()) - startedAt);
}

function parseSyncedCallEntry(m: SyncedChatMessage): CallChatEntry {
  try {
    const parsed = JSON.parse(m.text) as Partial<CallChatEntry>;
    const turns = Array.isArray(parsed.turns)
      ? parsed.turns.filter(
          (t): t is CallTranscriptTurn =>
            typeof t === 'object' &&
            t !== null &&
            (t.source === 'user' || t.source === 'model') &&
            typeof t.text === 'string',
        )
      : [];
    return {
      id: m.id,
      kind: 'call',
      startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : m.at,
      ...(typeof parsed.endedAt === 'number' ? { endedAt: parsed.endedAt } : {}),
      status: parsed.status === 'active' ? 'active' : 'ended',
      ...(typeof parsed.summary === 'string' && parsed.summary.trim() ? { summary: parsed.summary } : {}),
      turns,
    };
  } catch {
    return {
      id: m.id,
      kind: 'call',
      startedAt: m.at,
      endedAt: m.at,
      status: 'ended',
      summary: m.text || 'Voice call',
      turns: [],
    };
  }
}

interface InputRequestTimelineItem {
  id: string;
  kind: 'input_request';
  request: InputRequestView;
  at: number;
}

interface McpRequestTimelineItem {
  id: string;
  kind: 'mcp_request';
  request: McpConnectRequestView;
  at: number;
}

type TimelineItem =
  | UserChatEntry
  | AssistantChatEntry
  | CallChatEntry
  | TaskChatEntry
  | InputRequestTimelineItem
  | McpRequestTimelineItem;

function isAssistantTimelineItem(item: TimelineItem | undefined): boolean {
  return (
    item?.kind === 'assistant' ||
    item?.kind === 'task' ||
    item?.kind === 'input_request' ||
    item?.kind === 'mcp_request'
  );
}

/**
 * Builds the unified chat timeline, keeping native `call` entries as call rows,
 * folding legacy consecutive `source === 'voice'` bubbles into call rows,
 * converting MCP connect messages into single-message cards, and interleaving
 * task pills and secure input request cards chronologically as assistant-side rows.
 */
type CloudMetaById = ReadonlyMap<string, NonNullable<SyncedChatMessage['meta']>>;

/** Fills in what the desktop app's own copy of a message lacks. */
function withCloudMeta(entries: AnyChatEntry[], metaById: CloudMetaById): AnyChatEntry[] {
  if (metaById.size === 0) return entries;
  return entries.map((entry) => {
    if (entry.kind !== 'user' && entry.kind !== 'assistant') return entry;
    const meta = metaById.get(entry.id);
    if (!meta) return entry;
    const replyTo = entry.replyTo ?? meta.replyTo;
    const quote = replyTo ? { replyTo } : {};
    if (entry.kind === 'assistant') return { ...entry, meta: { ...meta, ...entry.meta }, ...quote };
    const images = entry.images ?? meta.images;
    return { ...entry, ...(images ? { images } : {}), ...quote };
  });
}

function buildTimelineItems(
  entries: AnyChatEntry[],
  tasks: readonly TaskChatEntry[],
  inputRequests: readonly InputRequestView[],
  hasMoreMessages: boolean,
): TimelineItem[] {
  const out: TimelineItem[] = [];
  let legacyCall: CallChatEntry | null = null;
  let oldestMessageAt = Infinity;

  const flushLegacy = () => {
    if (!legacyCall) return;
    const firstUser = legacyCall.turns.find((t) => t.source === 'user')?.text;
    legacyCall.summary = firstUser
      ? firstUser.length > 90
        ? `${firstUser.slice(0, 87)}…`
        : firstUser
      : `${legacyCall.turns.length} voice ${legacyCall.turns.length === 1 ? 'turn' : 'turns'}`;
    out.push(legacyCall);
    legacyCall = null;
  };

  for (const entry of entries) {
    if (entry.kind === 'call') {
      flushLegacy();
      if (entry.startedAt < oldestMessageAt) oldestMessageAt = entry.startedAt;
      // Active calls are already represented by the floating call orb above the composer.
      if (entry.status !== 'active') {
        out.push(entry);
      }
      continue;
    }
    if (entry.kind !== 'user' && entry.kind !== 'assistant') {
      continue;
    }
    if (entry.at < oldestMessageAt) oldestMessageAt = entry.at;

    if (entry.kind === 'assistant' && entry.meta?.mcpRequest) {
      flushLegacy();
      out.push({
        id: entry.id,
        kind: 'mcp_request',
        request: entry.meta.mcpRequest,
        at: entry.at,
      });
      continue;
    }

    if (
      entry.kind === 'assistant' &&
      !entry.streaming &&
      !entry.error &&
      !entry.text.trim() &&
      !(entry.meta?.images?.length) &&
      !(entry.meta?.files?.length) &&
      !(entry.meta?.links?.length)
    ) {
      continue;
    }

    if (entry.source === 'voice' && !(entry.kind === 'assistant' && entry.error)) {
      const turn: CallTranscriptTurn = {
        source: entry.kind === 'user' ? 'user' : 'model',
        text: entry.text,
        at: entry.at,
      };
      if (legacyCall && entry.at - (legacyCall.endedAt ?? legacyCall.startedAt) <= LEGACY_VOICE_CALL_GAP_MS) {
        legacyCall.turns.push(turn);
        legacyCall.endedAt = entry.at;
        legacyCall.legacyIds?.push(entry.id);
      } else {
        flushLegacy();
        legacyCall = {
          id: `voice-call-${entry.id}`,
          kind: 'call',
          startedAt: entry.at,
          endedAt: entry.at,
          status: 'ended',
          turns: [turn],
          legacyIds: [entry.id],
        };
      }
      continue;
    }
    flushLegacy();
    out.push(entry);
  }
  flushLegacy();

  // Merge consecutive ended calls into a single compact indicator row (e.g. "2 calls").
  const merged: TimelineItem[] = [];
  for (const item of out) {
    const prev = merged[merged.length - 1];
    if (
      item.kind === 'call' &&
      item.status !== 'active' &&
      prev?.kind === 'call' &&
      prev.status !== 'active'
    ) {
      const prevDur = prev.totalDurationMs ?? Math.max(0, (prev.endedAt ?? prev.startedAt) - prev.startedAt);
      const itemDur = item.totalDurationMs ?? Math.max(0, (item.endedAt ?? item.startedAt) - item.startedAt);
      merged[merged.length - 1] = {
        ...prev,
        endedAt: item.endedAt ?? item.startedAt,
        callCount: (prev.callCount ?? 1) + (item.callCount ?? 1),
        totalDurationMs: prevDur + itemDur,
      };
      continue;
    }
    merged.push(item);
  }

  // Interleave task pills chronologically as compact assistant-side rows.
  for (const task of tasks) {
    if (
      hasMoreMessages &&
      Number.isFinite(oldestMessageAt) &&
      !isTaskActive(task.status) &&
      task.createdAt < oldestMessageAt
    ) {
      continue;
    }
    merged.push(task);
  }

  // Interleave secure input request cards chronologically as single messages.
  for (const req of inputRequests) {
    if (
      hasMoreMessages &&
      Number.isFinite(oldestMessageAt) &&
      req.status !== 'pending' &&
      req.createdAt < oldestMessageAt
    ) {
      continue;
    }
    merged.push({
      id: `input-${req.id}`,
      kind: 'input_request',
      request: req,
      at: req.createdAt,
    });
  }

  merged.sort((a, b) => timelineItemAt(a) - timelineItemAt(b));
  return merged;
}

export interface EeveeShellProps {
  /** Provided on web when authenticated; on desktop populated from `window.granola.bootstrap()`. */
  user: SessionUser | null;
  /** Optional pre-fetched bootstrap payload from `/v1/bootstrap` to avoid startup waterfall. */
  initialBootstrap?: BootstrapPayload | null;
  onUserUpdated?: (user: SessionUser) => void;
  onSignedOut?: () => void;
}

const MOBILE_WEB_QUERY = '(max-width: 767px)';

/**
 * Unified Eevee app shell shared by both Web (`eevee.work`) and Desktop (Electron). Both render the
 * same UI; keep it that way (no `isDesktop` layout forks beyond window chrome).
 * - One full-page white canvas with floating nav tabs on the left (wide screens), or the canvas
 *   island on top with the nav bar underneath it (mobile web viewports). There is no sidebar.
 * - Desktop only adds a thin draggable title strip for the window (macOS traffic lights).
 * - Canvas: Chat thread, Task list/detail, or full Settings sections.
 */
export function EeveeShell({ user: externalUser, initialBootstrap, onUserUpdated, onSignedOut }: EeveeShellProps) {
  const bridge = getDesktopBridge();
  const isDesktop = Boolean(bridge);
  const [desktopPlatform, setDesktopPlatform] = useState<string | undefined>(() =>
    isDesktop && typeof navigator !== 'undefined' && /\bWindows\b/i.test(navigator.userAgent)
      ? 'win32'
      : undefined,
  );
  const isWindowsDesktop = isDesktop && desktopPlatform === 'win32';

  const [desktopUser, setDesktopUser] = useState<SessionUser | null>(null);
  const [desktopSupportsReply, setDesktopSupportsReply] = useState(false);
  const [desktopPendingReplies, setDesktopPendingReplies] = useState<UserChatEntry[]>([]);
  const [desktopCloudTasks, setDesktopCloudTasks] = useState<TaskChatEntry[]>([]);
  const [desktopCloudMeta, setDesktopCloudMeta] = useState<CloudMetaById>(new Map());
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus | null>(null);
  const [signingInCloud, setSigningInCloud] = useState(false);
  const [billing, setBilling] = useState<BillingSummary | null>(() => initialBootstrap?.billing ?? null);
  const [billingActionBusy, setBillingActionBusy] = useState(false);

  const activeUser = isDesktop ? desktopUser : externalUser;

  useEffect(() => {
    if (initialBootstrap?.billing !== undefined) {
      setBilling(initialBootstrap.billing);
    }
  }, [initialBootstrap?.billing]);

  const handleOpenCheckout = useCallback(async () => {
    setBillingActionBusy(true);
    try {
      const endpoint = billing?.hasCustomer && billing?.status === 'past_due'
        ? '/v1/billing/portal'
        : '/v1/billing/checkout';
      const body = endpoint === '/v1/billing/portal'
        ? { returnUrl: window.location.origin }
        : {
            successUrl: `${window.location.origin}/?billing=success`,
            cancelUrl: `${window.location.origin}/?billing=canceled`,
          };
      const res = await api<{ url: string }>(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (res.url) openOAuthUrl(res.url);
    } catch (err) {
      notify.error('Billing unavailable', {
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBillingActionBusy(false);
    }
  }, [billing?.hasCustomer, billing?.status]);
  const [isMobileWeb, setIsMobileWeb] = useState(() => {
    if (isDesktop || typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia(MOBILE_WEB_QUERY).matches;
  });

  useEffect(() => {
    if (isDesktop || typeof window === 'undefined' || !window.matchMedia) {
      setIsMobileWeb(false);
      return;
    }
    const mq = window.matchMedia(MOBILE_WEB_QUERY);
    const update = () => setIsMobileWeb(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, [isDesktop]);

  useEffect(() => {
    if (isDesktop || !activeUser?.id) return;
    return startMobileDeviceHeartbeat();
  }, [isDesktop, activeUser?.id]);

  const [chatState, setChatState] = useState<DesktopChatSnapshot>(() => ({
    entries: [],
    streamingEntryId: null,
    activeTaskIds: [],
    voicePhase: !bridge && isDevCallPreview() ? 'live' : 'idle',
    voiceMuted: false,
  }));
  const [inputRequests, setInputRequests] = useState<InputRequestView[]>([]);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [activeThread, setActiveThread] = useState<ActiveReplyThread | null>(null);
  const [heldMessage, setHeldMessage] = useState<{
    entry: UserBubbleEntry | AssistantBubbleEntry;
    bubble: HTMLElement;
  } | null>(null);
  const holdMessage = useCallback<MessageHoldHandler>((entry, bubble) => setHeldMessage({ entry, bubble }), []);
  const closeMessageMenu = useCallback(() => setHeldMessage(null), []);
  const openReplyThread = useCallback(
    (entry: UserBubbleEntry | AssistantBubbleEntry, autoFocus: boolean, bubbleEl?: HTMLElement | null) => {
      const root = entry.replyTo ?? toReplyTo({ id: entry.id, role: entry.kind, text: entry.text });
      const el =
        bubbleEl ??
        (document.querySelector(`[data-msg-id="${CSS.escape(entry.id)}"]`) as HTMLElement | null);
      const rect = el?.getBoundingClientRect();
      setActiveThread({
        root,
        autoFocus,
        sourceId: entry.id,
        ...(rect ? { sourceRect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height } } : {}),
      });
    },
    [],
  );
  const [activeSection, setActiveSection] = useState<ActiveSection>(getInitialSection);
  const [previewTaskId, setPreviewTaskId] = useState<string | null>(null);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [composerHeight, setComposerHeight] = useState(76);
  const [settingsMounted, setSettingsMounted] = useState(() => {
    const initial = getInitialSection();
    return initial !== 'chat';
  });

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const threadContentRef = useRef<HTMLDivElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const topFadeRef = useRef<HTMLDivElement | null>(null);
  const bottomFadeRef = useRef<HTMLDivElement | null>(null);
  const lastFadeRef = useRef<{
    top: string;
    bottom: string;
    topEl?: HTMLElement | null;
    bottomEl?: HTMLElement | null;
  }>({ top: '', bottom: '' });
  const settingsTopFadeRef = useRef<HTMLDivElement | null>(null);
  const lastSettingsFadeRef = useRef<{ top: string; topEl?: HTMLElement | null }>({ top: '' });
  const settingsScrollRef = useRef<HTMLDivElement | null>(null);
  const handleSettingsScrollTop = useCallback((scrollTop: number) => {
    updateTopFade(scrollTop, settingsTopFadeRef.current, lastSettingsFadeRef.current);
  }, []);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const receiptTrackerRef = useRef<ReceiptTracker | null>(null);
  const receiptMessageIdRef = useRef<string | null>(null);
  const webOutboxRef = useRef<OutboxItem[]>([]);
  const webOutboxFlushingRef = useRef(false);
  const webOutboxTimerRef = useRef<number | null>(null);
  const webActiveTurnRef = useRef<ActiveChatTurn | null>(null);
  const webWsOpenRef = useRef(false);
  const flushWebOutboxRef = useRef<(force?: boolean) => void>(() => undefined);
  const localBridgeRef = useRef<LocalBridgeStatus>({ reachable: false, port: null });
  const stickToBottomRef = useRef(true);
  stickToBottomRef.current = stickToBottom;
  const wasChatVisibleRef = useRef(false);
  const snapToBottomUntilRef = useRef(0);
  const [hasMoreMessages, setHasMoreMessages] = useState(
    () => Boolean(initialBootstrap?.hasMoreMessages),
  );
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const loadingOlderRef = useRef(false);
  const hasMoreMessagesRef = useRef(hasMoreMessages);
  hasMoreMessagesRef.current = hasMoreMessages;
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const [chatSlide] = useState(() => new ChatSlide());
  const chatListRef = useRef<HTMLDivElement | null>(null);
  const [mcpConnections, setMcpConnections] = useState<McpConnection[]>(
    () => initialBootstrap?.mcpConnections ?? [],
  );
  const [mcpAuthRequired, setMcpAuthRequired] = useState<McpConnection[]>([]);
  const notifiedMcpAuthIdsRef = useRef<Set<string>>(new Set());
  const lastMcpVerifyAtRef = useRef<number>(0);

  const tasks = useMemo(() => {
    const byKey = new Map<string, TaskChatEntry>();
    for (const entry of chatState.entries) {
      if (entry.kind !== 'task') continue;
      byKey.set(entry.taskId || entry.id, entry);
    }
    if (isDesktop) {
      for (const remote of desktopCloudTasks) {
        const key = remote.taskId || remote.id;
        const existing = byKey.get(key);
        if (!existing || remote.updatedAt >= existing.updatedAt) {
          byKey.set(key, existing ? { ...remote, id: existing.id } : remote);
        }
      }
    }
    return Array.from(byKey.values()).sort((a, b) => {
      const aActive = isTaskActive(a.status) ? 1 : 0;
      const bActive = isTaskActive(b.status) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.createdAt - a.createdAt;
    });
  }, [chatState.entries, desktopCloudTasks, isDesktop]);

  const chatEntries = useMemo(() => {
    if (!bridge) return chatState.entries;
    const merged = withCloudMeta(chatState.entries, desktopCloudMeta);
    if (desktopPendingReplies.length === 0) return merged;
    const knownIds = new Set(merged.map((e) => e.id));
    const pending = desktopPendingReplies.filter((e) => !knownIds.has(e.id));
    return pending.length > 0 ? [...merged, ...pending] : merged;
  }, [bridge, chatState.entries, desktopCloudMeta, desktopPendingReplies]);

  useEffect(() => {
    if (desktopPendingReplies.length === 0) return;
    const knownIds = new Set(chatState.entries.map((e) => e.id));
    if (desktopPendingReplies.some((e) => knownIds.has(e.id))) {
      setDesktopPendingReplies((prev) => prev.filter((e) => !knownIds.has(e.id)));
    }
  }, [chatState.entries, desktopPendingReplies]);
  const conversation = useMemo(() => {
    const items = buildTimelineItems(
      chatEntries.filter((entry) => !isReplyHidden(entry, chatState.receipt)),
      tasks,
      inputRequests,
      hasMoreMessages,
    );
    const activeReceipt = chatState.receipt;
    if (activeReceipt?.phase === 'typing') {
      const last = items.at(-1);
      const hasReply = items.some((entry) => entry.id === activeReceipt.replyId);
      if (last && last.id === activeReceipt.messageId && !hasReply) {
        const lastAt = last.kind === 'call' ? last.startedAt : last.kind === 'task' ? last.createdAt : last.at;
        return [
          ...items,
          {
            id: activeReceipt.replyId,
            kind: 'assistant' as const,
            text: '',
            at: lastAt + 1,
            source: 'text' as const,
            streaming: true,
          },
        ];
      }
    }
    return items;
  }, [chatEntries, chatState.receipt, tasks, inputRequests, hasMoreMessages]);
  const receipt = receiptForLatest(conversation, chatState.receipt);

  const threadMeta = useMemo(() => {
    const msgs = conversation.filter(
      (e): e is UserChatEntry | AssistantChatEntry => e.kind === 'user' || e.kind === 'assistant',
    );
    const counts = replyCountByRoot(msgs);
    const lastReplyIndex = new Map<string, number>();
    conversation.forEach((entry, idx) => {
      if ((entry.kind === 'user' || entry.kind === 'assistant') && entry.replyTo) {
        lastReplyIndex.set(entry.replyTo.id, idx);
      }
    });
    return { counts, lastReplyIndex };
  }, [conversation]);

  const previewTask = useMemo(
    () =>
      previewTaskId
        ? tasks.find((t) => t.id === previewTaskId || t.taskId === previewTaskId) ?? null
        : null,
    [tasks, previewTaskId],
  );

  // Desktop calls run in a hidden window, so their failures arrive with the chat state.
  // Skip old ones so reopening the window does not replay them.
  const voiceError = chatState.voiceError;
  const voiceErrorAt = voiceError?.at;
  useEffect(() => {
    if (!voiceError || Date.now() - voiceError.at > 60_000) return;
    notify.error('Voice call error', {
      id: 'voice-call-error',
      description: voiceErrorReason(voiceError.message),
      duration: 10_000,
    });
    // Each snapshot is a new object; `at` identifies the error.
  }, [voiceErrorAt]);

  const voiceActive = chatState.voicePhase === 'live' || chatState.voicePhase === 'connecting';
  const webCallRef = useRef<WebVoiceCallHandle | null>(null);

  useEffect(() => {
    return () => {
      void webCallRef.current?.end();
      webCallRef.current = null;
    };
  }, []);

  const handleToggleCall = useCallback(() => {
    if (bridge) {
      bridge.toggleTalk();
      return;
    }
    if (webCallRef.current || voiceActive) {
      const active = webCallRef.current;
      webCallRef.current = null;
      if (active) {
        void active.end();
      } else {
        setChatState((prev) => ({ ...prev, voicePhase: 'idle', voiceMuted: false }));
      }
      return;
    }

    void startWebVoiceCall({
      onPhaseChange: (phase) => {
        setChatState((prev) => ({
          ...prev,
          voicePhase: phase,
          ...(phase === 'idle' ? { voiceMuted: false } : {}),
        }));
        if (phase === 'idle') {
          webCallRef.current = null;
        }
      },
      onEnded: (record) => {
        if (!record) return;
        const callId = crypto.randomUUID();
        const callEntry: CallChatEntry = {
          id: callId,
          kind: 'call',
          startedAt: record.startedAt,
          endedAt: record.endedAt,
          status: 'ended',
          turns: record.turns,
        };
        setChatState((prev) => ({
          ...prev,
          entries: [...prev.entries, callEntry],
        }));
        const nextOutbox: OutboxItem[] = [
          ...webOutboxRef.current,
          {
            kind: 'call',
            id: callId,
            startedAt: record.startedAt,
            endedAt: record.endedAt,
            turns: record.turns,
            attempts: 0,
            nextAttemptAt: 0,
          },
        ];
        webOutboxRef.current = nextOutbox;
        if (externalUser?.id) {
          saveWebOutbox(externalUser.id, nextOutbox);
        }
        flushWebOutboxRef.current(true);
      },
      onError: (msg) => {
        notify.error('Voice call error', { description: msg });
      },
    })
      .then((handle) => {
        webCallRef.current = handle;
      })
      .catch((err) => {
        webCallRef.current = null;
        setChatState((prev) => ({ ...prev, voicePhase: 'idle', voiceMuted: false }));
        const msg = err instanceof Error ? err.message : 'Could not start voice call.';
        notify.error('Could not start call', { description: msg });
      });
  }, [bridge, voiceActive]);

  const handleToggleMute = useCallback(() => {
    if (bridge) {
      bridge.toggleMute();
      return;
    }
    setChatState((prev) => {
      const nextMuted = !prev.voiceMuted;
      webCallRef.current?.setMuted(nextMuted);
      return { ...prev, voiceMuted: nextMuted };
    });
  }, [bridge]);

  const selectSection = useCallback(
    (next: ActiveSection) => {
      setActiveSection(next);
      if (next !== 'chat') {
        setSettingsMounted(true);
      } else if (next === 'chat' && !isMobileWeb) {
        requestAnimationFrame(() => inputRef.current?.focus());
      }
      if (!isDesktop) {
        const nextPath =
          next === 'chat'
            ? '/'
            : next === 'general'
              ? '/settings'
              : `/${next}`;
        if (window.location.pathname !== nextPath) {
          window.history.replaceState(null, '', nextPath);
        }
      }
    },
    [isDesktop, isMobileWeb],
  );

  // ⌘, (or Ctrl+,) opens Settings from anywhere in the shell (web & desktop).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key !== ',' && event.code !== 'Comma') return;
      event.preventDefault();
      selectSection('general');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectSection]);

  // Sync theme on mount
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get('theme') ?? localStorage.getItem('eevee.theme');
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.dataset.theme = theme;
    }
  }, []);

  // Automatically monitor connected MCP servers so expired/revoked sessions surface immediately,
  // and keep inline MCP connect cards synchronized with live connection states.
  useEffect(() => {
    if (!activeUser) {
      setMcpConnections([]);
      setMcpAuthRequired([]);
      notifiedMcpAuthIdsRef.current.clear();
      return;
    }

    let cancelled = false;
    let inFlight = false;

    const applyConnections = (list: McpConnection[], newlyAuthRequired: McpConnection[] = []) => {
      if (cancelled) return;
      setMcpConnections(list);
      const needingAuth = list.filter((c) => c.enabled && c.state === 'auth_required');
      setMcpAuthRequired(needingAuth);

      for (const conn of list) {
        if (conn.state === 'connected' || !conn.enabled) {
          notifiedMcpAuthIdsRef.current.delete(conn.id);
        }
      }

      for (const conn of newlyAuthRequired) {
        if (!conn.enabled || notifiedMcpAuthIdsRef.current.has(conn.id)) continue;
        notifiedMcpAuthIdsRef.current.add(conn.id);
        notify.error(`${conn.name} needs sign-in`, {
          id: `mcp-auth-${conn.id}`,
          description: conn.error || 'Reconnect to keep using its tools.',
          action: {
            label: 'Connections',
            onClick: () => selectSection('connections'),
          },
        });
      }
    };

    const runVerify = async (minClientIntervalMs = 60_000) => {
      if (cancelled || inFlight) return;
      const now = Date.now();
      if (now - lastMcpVerifyAtRef.current < minClientIntervalMs) return;
      inFlight = true;
      lastMcpVerifyAtRef.current = now;
      markMcpVerified(now);
      try {
        const res = await api<{
          connections: McpConnection[];
          newlyAuthRequired?: McpConnection[];
        }>('/v1/mcp/connections/verify', {
          method: 'POST',
          body: '{}',
        });
        if (cancelled) return;
        applyConnections(res.connections, res.newlyAuthRequired ?? []);
        publishMcpConnections(res.connections);
      } catch {
        // Ignore transient network errors during background health checks.
      } finally {
        inFlight = false;
      }
    };

    const onExternalUpdate = (event: Event) => {
      const detail = (event as CustomEvent<McpConnection[]>).detail;
      if (!Array.isArray(detail)) return;
      applyConnections(detail);
    };

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void runVerify(60_000);
      }
    };

    // Handle OAuth return directly back into Chat when initiated from an inline MCP card.
    const params = new URLSearchParams(window.location.search);
    if (params.get('mcp_from') === 'chat') {
      const connectedName = params.get('mcp_connected');
      const mcpErr = params.get('mcp_error');
      if (connectedName) {
        notify.success(`${connectedName} connected`);
      } else if (mcpErr) {
        notify.error('MCP sign-in failed', { description: mcpErr });
      }
      params.delete('mcp_from');
      params.delete('mcp_connected');
      params.delete('mcp_error');
      const nextSearch = params.toString();
      const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', cleanUrl);
      void api<{ connections: McpConnection[] }>('/v1/mcp/connections')
        .then((res) => {
          if (cancelled) return;
          applyConnections(res.connections);
          publishMcpConnections(res.connections);
        })
        .catch(() => {});
    } else if (!initialBootstrap?.mcpConnections) {
      void api<{ connections: McpConnection[] }>('/v1/mcp/connections')
        .then((res) => {
          if (cancelled) return;
          applyConnections(res.connections);
        })
        .catch(() => {});
    }

    // Defer initial MCP verification until after startup paint/network settles.
    const idleTimer = window.setTimeout(() => {
      if (!cancelled && document.visibilityState === 'visible') {
        void runVerify(0);
      }
    }, 2_500);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void runVerify(60_000);
      }
    }, 5 * 60_000);

    window.addEventListener(MCP_CONNECTIONS_UPDATED_EVENT, onExternalUpdate);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      cancelled = true;
      window.clearTimeout(idleTimer);
      window.clearInterval(interval);
      window.removeEventListener(MCP_CONNECTIONS_UPDATED_EVENT, onExternalUpdate);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [activeUser, selectSection]);

  // Desktop bridge wiring
  useEffect(() => {
    if (!bridge) return;

    const focusComposer = () => {
      if (activeSection === 'chat') {
        inputRef.current?.focus();
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    };

    const rafId = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    window.addEventListener('focus', focusComposer);

    const refreshBootstrap = () => {
      void bridge.bootstrap().then((boot) => {
        if (boot.platform) {
          setDesktopPlatform(boot.platform);
        }
        if (boot.updateStatus) {
          setUpdateStatus(boot.updateStatus);
        }
        setDesktopSupportsReply(Boolean(boot.supportsChatReply));
        if (boot.user?.email) {
          setDesktopUser((prev) => ({
            name: boot.user!.name,
            email: boot.user!.email,
            image: prev?.email === boot.user!.email ? prev.image : null,
          }));
          void api<{ user: SessionUser }>('/v1/auth/session')
            .then((res) => {
              if (res.user?.email) setDesktopUser(res.user);
            })
            .catch(() => {});
        } else {
          setDesktopUser(null);
        }
      });
    };

    void bridge.getChatState().then((snap) => setChatState(snap));
    refreshBootstrap();

    const offChat = bridge.onChatUpdated((next) => setChatState(next));
    const offFocus = bridge.onComposerFocus(() => {
      setActiveSection('chat');
      requestAnimationFrame(() => inputRef.current?.focus());
    });
    const offDraft = bridge.onChatDraft((d) => {
      setActiveSection('chat');
      setDraft(d.text);
      setAttachments([...d.attachments]);
      setTimeout(() => inputRef.current?.focus(), 20);
    });
    const offAuth = bridge.onApiKeyChanged(() => {
      refreshBootstrap();
    });
    const offUpdate = bridge.onUpdateStatus?.((status) => {
      setUpdateStatus(status);
    });
    const offOpenSettings = bridge.onOpenSettings?.((tab) => {
      selectSection(tab ?? 'general');
    });

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('focus', focusComposer);
      offChat();
      offFocus();
      offDraft();
      offAuth();
      offUpdate?.();
      offOpenSettings?.();
    };
  }, [bridge, selectSection]);

  // Desktop mode: also fetch cloud tasks directly via api() so tasks created on web/voice/other
  // devices appear immediately even on desktop binaries whose main process doesn't sync /v1/tasks.
  useEffect(() => {
    if (!bridge || !desktopUser) {
      setDesktopCloudTasks([]);
      return;
    }

    let cancelled = false;
    let pollTimer: number | null = null;

    const loadDesktopCloudTasks = async () => {
      try {
        const [res, inputsRes] = await Promise.all([
          api<{ tasks?: CloudTaskSummary[] }>('/v1/tasks?limit=30'),
          api<{ inputs?: InputRequestView[] }>('/v1/inputs').catch(() => ({ inputs: [] })),
        ]);
        if (cancelled) return;
        const mapped: TaskChatEntry[] = (res.tasks ?? []).map(mapCloudTaskSummary);
        setDesktopCloudTasks(mapped);
        if (Array.isArray(inputsRes.inputs)) {
          setInputRequests(inputsRes.inputs);
        }
        const hasActive =
          mapped.some((t) => isTaskActive(t.status)) ||
          (inputsRes.inputs ?? []).some((r) => r.status === 'pending');
        scheduleNext(hasActive ? 4_000 : 30_000);
      } catch {
        if (!cancelled) scheduleNext(30_000);
      }
    };

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      pollTimer = window.setTimeout(() => {
        pollTimer = null;
        if (document.visibilityState === 'visible') {
          void loadDesktopCloudTasks();
        } else {
          scheduleNext(30_000);
        }
      }, delayMs);
    };

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void loadDesktopCloudTasks();
      }
    };

    void loadDesktopCloudTasks();
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [bridge, desktopUser]);

  // Desktop apps up to 0.17 drop a synced message's images, files, cards and quote, so read those from the
  // server whenever a message arrives. Eevee's screenshots then show without waiting for an app update.
  const newestMessageId = bridge
    ? chatState.entries.filter((e) => e.kind === 'user' || e.kind === 'assistant').at(-1)?.id
    : undefined;
  useEffect(() => {
    if (!bridge || !desktopUser || !newestMessageId) return;
    let cancelled = false;
    void api<{ messages?: SyncedChatMessage[] }>('/v1/chat/messages?limit=200')
      .then((res) => {
        if (cancelled) return;
        setDesktopCloudMeta(new Map((res.messages ?? []).flatMap((m) => (m.meta ? [[m.id, m.meta] as const] : []))));
      })
      .catch(() => undefined); // The next message tries again.
    return () => {
      cancelled = true;
    };
  }, [bridge, desktopUser, newestMessageId]);

  // Web mode: load synced chat history + cloud tasks from D1 and subscribe to live updates
  const webDeviceIdRef = useRef<string>('');
  if (!webDeviceIdRef.current) {
    webDeviceIdRef.current = `web-${crypto.randomUUID()}`;
  }
  const externalUserId = externalUser?.id ?? null;
  const applyBootstrapRef = useRef<((boot: BootstrapPayload) => void) | null>(null);
  const latestInitialBootstrapRef = useRef<BootstrapPayload | null | undefined>(initialBootstrap);
  latestInitialBootstrapRef.current = initialBootstrap;

  useEffect(() => {
    if (bridge || !externalUserId) return;
    const userId = externalUserId;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let pingTimer: number | null = null;
    let reconnectTimer: number | null = null;
    let activePollTimer: number | null = null;
    let reconnectAttempt = 0;
    let connectedOnce = false;

    const entryTime = (entry: AnyChatEntry): number => {
      if (entry.kind === 'call') return entry.startedAt;
      if (entry.kind === 'task') return entry.createdAt;
      return entry.at;
    };

    const toEntry = (m: SyncedChatMessage): AnyChatEntry =>
      m.role === 'call'
        ? parseSyncedCallEntry(m)
        : m.role === 'assistant'
          ? {
              id: m.id,
              kind: 'assistant' as const,
              text: m.text,
              at: m.at,
              source: m.source ?? 'text',
              ...(m.meta ? { meta: m.meta } : {}),
              ...(m.meta?.replyTo ? { replyTo: m.meta.replyTo } : {}),
              ...(m.error ? { error: m.error } : {}),
            }
          : {
              id: m.id,
              kind: 'user' as const,
              text: m.text,
              at: m.at,
              source: m.source === 'voice' ? 'voice' : 'text',
              ...(m.meta?.images?.length ? { images: m.meta.images } : {}),
              ...(m.meta?.replyTo ? { replyTo: m.meta.replyTo } : {}),
            };

    const outboxToEntries = (items: OutboxItem[]): AnyChatEntry[] =>
      items.map((item) =>
        item.kind === 'call'
          ? {
              id: item.id,
              kind: 'call' as const,
              startedAt: item.startedAt,
              endedAt: item.endedAt,
              status: 'ended' as const,
              ...(item.summary ? { summary: item.summary } : {}),
              turns: item.turns,
            }
          : {
              id: item.id,
              kind: 'user' as const,
              text: item.text,
              at: item.at,
              source: 'text' as const,
              ...(item.images?.length ? { images: item.images } : {}),
              ...(item.attachments?.length
                ? {
                    attachments: item.attachments.map((att) => ({
                      ...att,
                      kind: att.kind ?? 'image',
                    })),
                  }
                : {}),
              ...(item.replyTo ? { replyTo: item.replyTo } : {}),
            },
      );

    const mergeEntries = (prev: AnyChatEntry[], incoming: AnyChatEntry[]): AnyChatEntry[] => {
      if (incoming.length === 0) return prev;
      const byId = new Map<string, AnyChatEntry>();
      for (const e of prev) byId.set(e.id, e);
      for (const item of incoming) {
        const existing = byId.get(item.id);
        if (existing && existing.kind === 'assistant' && existing.streaming) {
          continue;
        }
        if (existing && existing.kind === 'user' && item.kind === 'user' && existing.attachments && !item.attachments) {
          byId.set(item.id, { ...item, attachments: existing.attachments });
        } else {
          byId.set(item.id, item);
        }
      }
      return Array.from(byId.values()).sort((a, b) => entryTime(a) - entryTime(b));
    };

    const startOrUpdateReceipt = (
      messageId: string,
      replyId: string,
      initialPhase: 'sending' | 'sent' | 'read' | 'typing',
    ): ReceiptTracker => {
      if (receiptMessageIdRef.current === messageId && receiptTrackerRef.current) {
        if (initialPhase === 'sent') receiptTrackerRef.current.delivered(replyId);
        else if (initialPhase === 'read' || initialPhase === 'typing') receiptTrackerRef.current.opened(replyId);
        return receiptTrackerRef.current;
      }
      receiptTrackerRef.current?.cancel();
      receiptMessageIdRef.current = messageId;
      const tracker = trackReceipt({ messageId, replyId, initialPhase }, (next) => {
        if (!cancelled) setChatState((prev) => ({ ...prev, receipt: next }));
      });
      receiptTrackerRef.current = tracker;
      return tracker;
    };

    const syncActiveTurn = (turn: ActiveChatTurn | null | undefined) => {
      if (turn === undefined) return;
      webActiveTurnRef.current = turn;
      if (turn) {
        startOrUpdateReceipt(turn.messageId, turn.replyId, turn.status === 'running' ? 'read' : 'sent');
        ensureActivePoll();
      } else {
        stopActivePoll();
        // If there are no unsent messages in the local outbox, the active turn already finished.
        const hasPendingOutbox = webOutboxRef.current.some((item) => item.kind === 'message');
        if (!hasPendingOutbox && receiptTrackerRef.current) {
          receiptTrackerRef.current.replied();
        }
      }
    };

    const stopActivePoll = () => {
      if (activePollTimer !== null) {
        window.clearInterval(activePollTimer);
        activePollTimer = null;
      }
    };

    const ensureActivePoll = () => {
      if (activePollTimer !== null) return;
      activePollTimer = window.setInterval(() => {
        if (cancelled) {
          stopActivePoll();
          return;
        }
        if (!webActiveTurnRef.current) {
          stopActivePoll();
          return;
        }
        // Only poll when WS is disconnected (or after 12s as a gentle safety net).
        if (!webWsOpenRef.current || Date.now() - webActiveTurnRef.current.startedAt > 12_000) {
          void loadWebState();
        }
      }, 3_000);
    };

    const loadWebState = async () => {
      const [msgRes, taskRes, inputRes] = await Promise.all([
        api<{ messages?: SyncedChatMessage[]; hasMore?: boolean; activeTurn?: ActiveChatTurn | null }>(
          '/v1/chat/messages?limit=40',
        ).catch(() => null),
        api<{ tasks?: CloudTaskSummary[] }>('/v1/tasks?limit=30&summary=1').catch(() => null),
        api<{ inputs?: InputRequestView[] }>('/v1/inputs').catch(() => null),
      ]);
      if (cancelled) return;

      const msgEntries: AnyChatEntry[] = (msgRes?.messages ?? []).map(toEntry);
      const taskEntries: TaskChatEntry[] = (taskRes?.tasks ?? []).map(mapCloudTaskSummary);
      if (Array.isArray(inputRes?.inputs)) {
        setInputRequests(inputRes.inputs);
      }

      if (msgRes) {
        // Reconcile outbox: any message already present on server can be dropped from pending outbox.
        const remoteIds = new Set((msgRes.messages ?? []).map((m) => m.id));
        const remaining = webOutboxRef.current.filter((item) => !remoteIds.has(item.id));
        if (remaining.length !== webOutboxRef.current.length) {
          webOutboxRef.current = remaining;
          saveWebOutbox(userId, remaining);
        }
      }

      setChatState((prev) => {
        const hadOlder = prev.entries.some((e) => e.kind !== 'task');
        if (!hadOlder && msgRes) {
          setHasMoreMessages(Boolean(msgRes.hasMore));
        }
        return {
          ...prev,
          entries: mergeEntries(prev.entries, [...msgEntries, ...taskEntries, ...outboxToEntries(webOutboxRef.current)]),
        };
      });

      if (msgRes && 'activeTurn' in msgRes) {
        syncActiveTurn(msgRes.activeTurn ?? null);
      }
    };

    const refreshWebTasks = async () => {
      const taskRes = await api<{ tasks?: CloudTaskSummary[] }>('/v1/tasks?limit=30&summary=1').catch(() => ({
        tasks: [],
      }));
      if (cancelled) return;
      const taskEntries: TaskChatEntry[] = (taskRes.tasks ?? []).map(mapCloudTaskSummary);
      setChatState((prev) => ({
        ...prev,
        entries: mergeEntries(prev.entries, taskEntries),
      }));
    };

    const persistOutbox = (next: OutboxItem[]) => {
      webOutboxRef.current = next;
      saveWebOutbox(userId, next);
    };

    const scheduleOutboxRetry = (delayMs: number) => {
      if (cancelled) return;
      if (webOutboxTimerRef.current !== null) window.clearTimeout(webOutboxTimerRef.current);
      webOutboxTimerRef.current = window.setTimeout(() => {
        webOutboxTimerRef.current = null;
        void flushOutbox(false);
      }, Math.max(250, delayMs));
    };

    const flushOutbox = async (force = false) => {
      if (cancelled || webOutboxFlushingRef.current) return;
      if (webOutboxRef.current.length === 0) return;
      webOutboxFlushingRef.current = true;
      try {
        while (!cancelled && webOutboxRef.current.length > 0) {
          const item = webOutboxRef.current[0]!;
          const now = Date.now();
          if (!force && item.nextAttemptAt > now) {
            scheduleOutboxRetry(item.nextAttemptAt - now);
            break;
          }

          if (item.kind === 'call') {
            try {
              await api('/v1/chat/messages', {
                method: 'POST',
                headers: { 'x-eevee-device-id': webDeviceIdRef.current },
                body: JSON.stringify({
                  messages: [
                    {
                      id: item.id,
                      role: 'call',
                      source: 'voice',
                      text: JSON.stringify({
                        startedAt: item.startedAt,
                        endedAt: item.endedAt,
                        status: 'ended',
                        ...(item.summary ? { summary: item.summary } : {}),
                        turns: item.turns.slice(-60),
                      }),
                      at: item.startedAt,
                    },
                  ],
                }),
              });
              persistOutbox(webOutboxRef.current.filter((entry) => entry.id !== item.id));
              continue;
            } catch (err) {
              if (isRetryableTransportError(err)) {
                const attempts = item.attempts + 1;
                const delay = outboxRetryDelayMs(attempts);
                persistOutbox(
                  webOutboxRef.current.map((entry) =>
                    entry.id === item.id ? { ...entry, attempts, nextAttemptAt: Date.now() + delay } : entry,
                  ),
                );
                scheduleOutboxRetry(delay);
                break;
              }
              persistOutbox(webOutboxRef.current.filter((entry) => entry.id !== item.id));
              continue;
            }
          }

          let currentItem: OutboxChatMessage = item;
          try {
            // Upload images to R2 once so retries never re-upload large blobs.
            if (currentItem.attachments?.length && !currentItem.images?.length) {
              const uploaded = await Promise.all(
                currentItem.attachments.map((att) =>
                  uploadChatAttachment({ ...att, kind: att.kind ?? 'image' }, currentItem.id),
                ),
              ).catch(() => null);
              if (uploaded && uploaded.length > 0) {
                const uploadedRefs = uploaded.flatMap((img) =>
                  img.attachmentId ? [{ ...img, attachmentId: img.attachmentId }] : [],
                );
                if (uploadedRefs.length > 0) {
                  currentItem = { ...currentItem, images: uploadedRefs };
                  persistOutbox(
                    webOutboxRef.current.map((entry) => (entry.id === currentItem.id ? currentItem : entry)),
                  );
                  setChatState((prev) => ({
                    ...prev,
                    entries: prev.entries.map((entry) =>
                      entry.id === currentItem.id && entry.kind === 'user'
                        ? { ...entry, images: uploaded }
                        : entry,
                    ),
                  }));
                }
              }
            }

            const bridgeStatus = localBridgeRef.current;
            const webHasLocalTv = Boolean(
              bridgeStatus.reachable && bridgeStatus.port !== null && bridgeStatus.tv?.paired,
            );

            const res = await sendDurableChatMessage(
              {
                id: currentItem.id,
                text: currentItem.text,
                at: currentItem.at,
                ...(currentItem.replyTo ? { replyTo: currentItem.replyTo } : {}),
                ...(currentItem.images?.length
                  ? { images: currentItem.images }
                  : currentItem.attachments?.length
                    ? {
                        attachments: currentItem.attachments.map((att) => ({
                          name: att.name,
                          mimeType: att.mimeType,
                          dataBase64: att.dataBase64,
                        })),
                      }
                    : {}),
                mode: currentItem.mode ?? 'auto',
                ...(webHasLocalTv ? { desktopContext: { capabilities: ['tv_control'] } } : {}),
              },
              webDeviceIdRef.current,
            );

            persistOutbox(webOutboxRef.current.filter((entry) => entry.id !== currentItem.id));

            // Transition Sending (clock) -> Sent (single check) immediately on server ack.
            const tracker = startOrUpdateReceipt(currentItem.id, res.turn.replyId, 'sending');
            tracker.delivered(res.turn.replyId);
            if (res.turn.status === 'running') {
              tracker.opened(res.turn.replyId);
            }
            if (res.turn.status !== 'completed') {
              webActiveTurnRef.current = {
                messageId: currentItem.id,
                replyId: res.turn.replyId,
                status: res.turn.status === 'running' ? 'running' : 'queued',
                startedAt: Date.now(),
              };
              ensureActivePoll();
            }
          } catch (err) {
            if (isRetryableTransportError(err)) {
              const attempts = currentItem.attempts + 1;
              const delay = outboxRetryDelayMs(attempts);
              persistOutbox(
                webOutboxRef.current.map((entry) =>
                  entry.id === currentItem.id ? { ...currentItem, attempts, nextAttemptAt: Date.now() + delay } : entry,
                ),
              );
              scheduleOutboxRetry(delay);
              break;
            }
            // Permanent client error (e.g. subscription/billing limit): clear from outbox and surface a toast, never an error bubble.
            persistOutbox(webOutboxRef.current.filter((entry) => entry.id !== currentItem.id));
            if (receiptMessageIdRef.current === currentItem.id) {
              receiptTrackerRef.current?.cancel();
              receiptTrackerRef.current = null;
              receiptMessageIdRef.current = null;
              setChatState((prev) => ({ ...prev, receipt: undefined }));
            }
            notify.error('Could not send message', {
              description: err instanceof Error ? err.message : 'Please try again.',
            });
          }
        }
      } finally {
        webOutboxFlushingRef.current = false;
      }
    };

    flushWebOutboxRef.current = (force = false) => {
      void flushOutbox(force);
    };

    const connectWs = () => {
      if (cancelled) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/v1/chat/ws?deviceId=${encodeURIComponent(webDeviceIdRef.current)}`;
      let socket: WebSocket;
      try {
        socket = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }
      ws = socket;

      socket.addEventListener('open', () => {
        if (ws !== socket || cancelled) return;
        webWsOpenRef.current = true;
        const isReconnect = connectedOnce;
        connectedOnce = true;
        reconnectAttempt = 0;
        if (isReconnect) {
          void loadWebState();
        }
        void flushOutbox(true);
        if (pingTimer !== null) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
          if (ws === socket && socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ type: 'ping' }));
            } catch {}
          }
        }, 25_000);
      });

      socket.addEventListener('message', (evt) => {
        if (ws !== socket || cancelled) return;
        if (typeof evt.data !== 'string') return;
        let data: Record<string, unknown>;
        try {
          const parsed = JSON.parse(evt.data);
          if (typeof parsed !== 'object' || parsed === null) return;
          data = parsed as Record<string, unknown>;
        } catch {
          return;
        }
        if (data.type === 'connected') {
          if ('activeTurn' in data) {
            syncActiveTurn((data.activeTurn as ActiveChatTurn | null) ?? null);
          }
          return;
        }
        if (data.type === 'chat.turn') {
          const status = typeof data.status === 'string' ? data.status : '';
          const messageId = typeof data.messageId === 'string' ? data.messageId : '';
          const replyId = typeof data.replyId === 'string' ? data.replyId : '';
          if (status === 'opened' && messageId && replyId) {
            webActiveTurnRef.current = {
              messageId,
              replyId,
              status: 'running',
              startedAt: Date.now(),
            };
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
            if (!messageId || webActiveTurnRef.current?.messageId === messageId) {
              webActiveTurnRef.current = null;
              stopActivePoll();
            }
            if (!messageId || receiptMessageIdRef.current === messageId) {
              receiptTrackerRef.current?.replied();
            }
            const clientActions = parseDesktopClientActions(data.clientActions);
            const targetDeviceId = typeof data.targetDeviceId === 'string' ? data.targetDeviceId : undefined;
            const bridgeStatus = localBridgeRef.current;
            const localTvPort =
              bridgeStatus.reachable && bridgeStatus.port !== null && bridgeStatus.tv?.paired
                ? bridgeStatus.port
                : null;
            if (
              clientActions.length > 0 &&
              localTvPort !== null &&
              (!targetDeviceId || targetDeviceId === webDeviceIdRef.current)
            ) {
              for (const action of clientActions) {
                if (action.type === 'tv_control') {
                  const { type: _type, ...args } = action;
                  void controlLocalTv(localTvPort, args).catch(() => undefined);
                }
              }
            }
            if (Array.isArray(data.inputRequests) && data.inputRequests.length > 0) {
              const incomingReqs = data.inputRequests as InputRequestView[];
              setInputRequests((prev) => {
                const byId = new Map<string, InputRequestView>();
                for (const item of prev) byId.set(item.id, item);
                for (const req of incomingReqs) if (typeof req?.id === 'string') byId.set(req.id, req);
                return Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt);
              });
            }
            if (Array.isArray(data.mcpRequests) && data.mcpRequests.length > 0) {
              const incomingMcp = data.mcpRequests as McpConnectRequestView[];
              setChatState((prev) => ({
                ...prev,
                entries: mergeEntries(
                  prev.entries,
                  incomingMcp.map((req) => ({
                    id: req.id,
                    kind: 'assistant' as const,
                    text: '',
                    at: req.createdAt,
                    source: 'text' as const,
                    meta: { mcpRequest: req },
                  })),
                ),
              }));
            }
            if (Array.isArray(data.startedTasks) && data.startedTasks.length > 0) {
              void refreshWebTasks();
            }
            return;
          }
          if (status === 'failed') {
            if (!messageId || webActiveTurnRef.current?.messageId === messageId) {
              webActiveTurnRef.current = null;
              stopActivePoll();
            }
            if (!messageId || receiptMessageIdRef.current === messageId) {
              receiptTrackerRef.current?.failed();
            }
            return;
          }
        }
        if (data.type === 'chat.upsert' && Array.isArray(data.messages)) {
          const incoming = (data.messages as SyncedChatMessage[])
            .filter((m) => m && typeof m.id === 'string' && typeof m.at === 'number')
            .map(toEntry);
          if (incoming.length > 0) {
            for (const item of incoming) {
              if (item.kind === 'assistant' && !item.error) {
                if (
                  webActiveTurnRef.current?.replyId === item.id ||
                  receiptMessageIdRef.current !== null
                ) {
                  receiptTrackerRef.current?.replied();
                }
              }
            }
            setChatState((prev) => ({
              ...prev,
              entries: mergeEntries(prev.entries, incoming),
            }));
          }
          return;
        }
        if (data.type === 'chat.delete' && typeof data.id === 'string') {
          const deletedId = data.id;
          setChatState((prev) => ({
            ...prev,
            entries: prev.entries.filter((e) => e.id !== deletedId),
          }));
          return;
        }
        if (data.type === 'chat.clear') {
          setChatState((prev) => ({
            ...prev,
            entries: prev.entries.filter((e) => e.kind === 'task'),
          }));
          return;
        }
        if (data.type === 'task.updated') {
          void refreshWebTasks();
          return;
        }
        if (data.type === 'input.updated' && data.request && typeof data.request === 'object') {
          const req = data.request as InputRequestView;
          if (typeof req.id === 'string') {
            setInputRequests((prev) => {
              const next = prev.filter((item) => item.id !== req.id);
              return [req, ...next].sort((a, b) => b.createdAt - a.createdAt);
            });
          }
        }
      });

      const onDisconnect = () => {
        if (ws !== socket) return;
        ws = null;
        webWsOpenRef.current = false;
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        scheduleReconnect();
      };

      socket.addEventListener('close', onDisconnect);
      socket.addEventListener('error', onDisconnect);
    };

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer !== null) return;
      const delay = Math.min(2_000 * 2 ** reconnectAttempt, 30_000);
      reconnectAttempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connectWs();
      }, delay);
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void loadWebState();
        void flushOutbox(true);
        void getLocalBridgeStatus(undefined, 700).then((st) => {
          localBridgeRef.current = st;
        });
      }
    };
    const onOnline = () => {
      void flushOutbox(true);
      void loadWebState();
      if (!ws) connectWs();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    void getLocalBridgeStatus(undefined, 700).then((st) => {
      localBridgeRef.current = st;
    });

    const applyBootstrapPayload = (boot: BootstrapPayload) => {
      if (cancelled || boot.user?.id !== userId) return;
      const msgEntries: AnyChatEntry[] = (boot.messages ?? []).map(toEntry);
      const remoteIds = new Set((boot.messages ?? []).map((m) => m.id));
      const remainingOutbox = webOutboxRef.current.filter((item) => !remoteIds.has(item.id));
      if (remainingOutbox.length !== webOutboxRef.current.length) {
        persistOutbox(remainingOutbox);
      }
      const taskEntries: TaskChatEntry[] = (boot.tasks ?? []).map(mapCloudTaskSummary);
      setHasMoreMessages(Boolean(boot.hasMoreMessages));
      if (Array.isArray(boot.inputs)) {
        setInputRequests(boot.inputs);
      }
      if (Array.isArray(boot.mcpConnections)) {
        setMcpConnections(boot.mcpConnections);
      }
      setChatState((prev) => ({
        ...prev,
        entries: mergeEntries(
          prev.entries.filter((e) => e.kind === 'assistant' && e.streaming),
          [...msgEntries, ...taskEntries, ...outboxToEntries(remainingOutbox)],
        ),
      }));
      const lastPending = [...remainingOutbox].reverse().find((item) => item.kind === 'message');
      if (lastPending) {
        startOrUpdateReceipt(lastPending.id, crypto.randomUUID(), 'sending');
      } else if ('activeTurn' in boot) {
        syncActiveTurn(boot.activeTurn ?? null);
      }
    };
    applyBootstrapRef.current = applyBootstrapPayload;

    // Hydrate any messages queued while offline or before reload.
    const savedOutbox = loadWebOutbox(userId);
    webOutboxRef.current = savedOutbox;

    const initialBoot = latestInitialBootstrapRef.current;
    if (initialBoot && initialBoot.user?.id === userId) {
      applyBootstrapPayload(initialBoot);
    } else {
      if (savedOutbox.length > 0) {
        setChatState((prev) => ({
          ...prev,
          entries: mergeEntries(prev.entries, outboxToEntries(savedOutbox)),
        }));
      }
      void loadWebState();
    }
    if (webOutboxRef.current.length > 0) {
      void flushOutbox(true);
    }
    connectWs();

    return () => {
      cancelled = true;
      if (applyBootstrapRef.current === applyBootstrapPayload) {
        applyBootstrapRef.current = null;
      }
      webWsOpenRef.current = false;
      stopActivePoll();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      if (webOutboxTimerRef.current !== null) {
        window.clearTimeout(webOutboxTimerRef.current);
        webOutboxTimerRef.current = null;
      }
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (ws) {
        try {
          ws.close(1000, 'unmount');
        } catch {}
      }
    };
  }, [bridge, externalUserId]);

  // Reconcile fresh `/v1/bootstrap` responses into an already-hydrated cached shell without bouncing WS.
  useEffect(() => {
    if (bridge || !initialBootstrap) return;
    applyBootstrapRef.current?.(initialBootstrap);
  }, [bridge, initialBootstrap]);

  useEffect(() => {
    if (bridge || activeSection !== 'chat') return;
    void getLocalBridgeStatus(undefined, 700).then((st) => {
      localBridgeRef.current = st;
    });
  }, [bridge, activeSection]);

  // Idle-prefetch Settings and task preview chunks after initial paint so screen switches feel instant.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadSettingsPage();
      void loadTaskPreviewModal();
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, []);

  // Load older chat history page on scroll-up with cursor pagination.
  const loadOlderMessages = useCallback(async () => {
    if (bridge || !externalUser || loadingOlderRef.current || !hasMoreMessagesRef.current) return;
    let oldestAt = Infinity;
    let oldestId = '';
    for (const entry of chatState.entries) {
      if (entry.kind === 'task' || entry.kind === 'divider') continue;
      const at = entry.kind === 'call' ? entry.startedAt : entry.at;
      if (at < oldestAt || (at === oldestAt && entry.id < oldestId)) {
        oldestAt = at;
        oldestId = entry.id;
      }
    }
    if (!Number.isFinite(oldestAt) || !oldestId) return;

    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    try {
      const res = await api<{ messages?: SyncedChatMessage[]; hasMore?: boolean }>(
        `/v1/chat/messages?limit=40&before=${oldestAt}&beforeId=${encodeURIComponent(oldestId)}`,
      );
      const incoming: AnyChatEntry[] = (res.messages ?? []).map((m) =>
        m.role === 'call'
          ? parseSyncedCallEntry(m)
          : m.role === 'assistant'
            ? {
                id: m.id,
                kind: 'assistant' as const,
                text: m.text,
                at: m.at,
                source: m.source ?? 'text',
                ...(m.meta ? { meta: m.meta } : {}),
                ...(m.error ? { error: m.error } : {}),
              }
            : {
                id: m.id,
                kind: 'user' as const,
                text: m.text,
                at: m.at,
                source: m.source === 'voice' ? 'voice' : 'text',
                ...(m.meta?.images?.length ? { images: m.meta.images } : {}),
                ...(m.meta?.replyTo ? { replyTo: m.meta.replyTo } : {}),
              },
      );
      setHasMoreMessages(Boolean(res.hasMore));
      if (incoming.length > 0) {
        const viewport = viewportRef.current;
        if (viewport) {
          prependAnchorRef.current = {
            scrollHeight: viewport.scrollHeight,
            scrollTop: viewport.scrollTop,
          };
        }
        setChatState((prev) => {
          const byId = new Map<string, AnyChatEntry>();
          for (const e of incoming) byId.set(e.id, e);
          for (const e of prev.entries) byId.set(e.id, e);
          const entryTime = (e: AnyChatEntry) =>
            e.kind === 'call' ? e.startedAt : e.kind === 'task' ? e.createdAt : e.at;
          return {
            ...prev,
            entries: Array.from(byId.values()).sort((a, b) => entryTime(a) - entryTime(b)),
          };
        });
      }
    } catch {
      // Ignore transient error; user can scroll again to retry.
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderMessages(false);
    }
  }, [bridge, externalUser, chatState.entries]);

  // Preserve exact scroll offset when older messages are prepended above the viewport.
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const el = viewportRef.current;
    if (!anchor || !el) return;
    prependAnchorRef.current = null;
    const delta = el.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      el.scrollTop = anchor.scrollTop + delta;
    }
  }, [conversation]);

  const snapChatToBottom = useCallback((el: HTMLDivElement) => {
    // Suppress onScroll from falsely clearing stickToBottom while content-visibility: auto
    // lays out newly revealed bottom rows or programmatic scroll events settle.
    snapToBottomUntilRef.current = performance.now() + 250;
    el.scrollTop = el.scrollHeight;
    updateEdgeFades(el, topFadeRef.current, bottomFadeRef.current, lastFadeRef.current);
  }, []);

  // Keep chat scrolled to bottom before paint when entering chat (e.g. returning from Settings)
  // or when content changes while stickToBottom is active.
  useLayoutEffect(() => {
    const isChatVisible = activeSection === 'chat';
    const justEnteredChat = isChatVisible && !wasChatVisibleRef.current;
    wasChatVisibleRef.current = isChatVisible;

    if (!isChatVisible) {
      lastFadeRef.current = { top: '', bottom: '' };
      return;
    }
    const el = viewportRef.current;
    if (!el) return;

    if (justEnteredChat) {
      stickToBottomRef.current = true;
      setStickToBottom(true);
    }

    if (stickToBottomRef.current) {
      snapChatToBottom(el);
      chatSlide.play(el, chatListRef.current, composerHeight);
      if (justEnteredChat) {
        // Re-snap after the first frame in case content-visibility: auto expands
        // newly revealed bottom rows on mount.
        const rafId = requestAnimationFrame(() => {
          if (viewportRef.current && stickToBottomRef.current) {
            snapChatToBottom(viewportRef.current);
          }
        });
        return () => cancelAnimationFrame(rafId);
      }
    } else {
      chatSlide.skip(el, chatListRef.current, composerHeight);
    }
  }, [
    conversation,
    inputRequests,
    tasks,
    composerHeight,
    activeSection,
    snapChatToBottom,
    chatSlide,
  ]);

  // Sync the Settings top fade before paint when switching sections or returning from Chat.
  useLayoutEffect(() => {
    if (activeSection === 'chat') {
      lastSettingsFadeRef.current = { top: '' };
      return;
    }
    updateTopFade(settingsScrollRef.current?.scrollTop ?? 0, settingsTopFadeRef.current, lastSettingsFadeRef.current);
  }, [activeSection]);

  // Observe composer + thread content size for dynamic bottom padding & auto-scroll
  useEffect(() => {
    if (activeSection !== 'chat') return;
    const viewport = viewportRef.current;
    const content = threadContentRef.current;
    const composerWrap = composerWrapRef.current;
    if (!viewport) return;

    const ro = new ResizeObserver(() => {
      if (composerWrap) {
        const nextHeight = Math.ceil(composerWrap.getBoundingClientRect().height);
        if (nextHeight > 0) setComposerHeight(nextHeight);
      }
      if (stickToBottomRef.current) {
        snapChatToBottom(viewport);
      } else {
        updateEdgeFades(viewport, topFadeRef.current, bottomFadeRef.current, lastFadeRef.current);
      }
      chatSlide.settle(viewport, chatListRef.current);
    });

    ro.observe(viewport);
    if (content) ro.observe(content);
    if (composerWrap) ro.observe(composerWrap);

    return () => ro.disconnect();
  }, [activeSection, snapChatToBottom, chatSlide]);

  const handleSubmit = async (
    overrideText?: string,
    overrideAttachments?: ChatAttachment[],
    overrideReplyTo?: ReplyTo,
  ) => {
    const text = (overrideText !== undefined ? overrideText : draft).trim();
    const currentAttachments =
      overrideAttachments !== undefined ? [...overrideAttachments] : overrideText !== undefined ? [] : [...attachments];
    const currentReply = overrideReplyTo ?? null;
    if (!text && currentAttachments.length === 0) return;

    if (overrideText === undefined) {
      setDraft('');
      setAttachments([]);
    }
    setStickToBottom(true);

    if (bridge) {
      if (currentReply && !desktopSupportsReply && desktopUser) {
        // Installed desktop binaries built before sendChatPrompt accepted replyTo silently
        // drop the quote. Send directly through bridge.apiFetch -> /v1/chat/send so replies
        // work over OTA immediately; the server broadcasts chat.upsert and chat.turn back
        // over desktop's sync WebSocket.
        const now = Date.now();
        const userId = crypto.randomUUID();
        const userEntry: UserChatEntry = {
          id: userId,
          kind: 'user',
          text,
          at: now,
          source: 'text',
          ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
          replyTo: currentReply,
        };
        setDesktopPendingReplies((prev) => [...prev, userEntry]);
        setDesktopCloudMeta((prev) => {
          const next = new Map(prev);
          next.set(userId, { ...(next.get(userId) ?? {}), replyTo: currentReply });
          return next;
        });
        try {
          await sendDurableChatMessage({
            id: userId,
            text: text || ATTACHMENT_ONLY_TEXT,
            at: now,
            replyTo: currentReply,
            ...(currentAttachments.length > 0
              ? {
                  attachments: currentAttachments.map((att) => ({
                    name: att.name,
                    mimeType: att.mimeType,
                    dataBase64: att.dataBase64,
                  })),
                }
              : {}),
            mode: 'auto',
          });
        } catch (err) {
          setDesktopPendingReplies((prev) => prev.filter((e) => e.id !== userId));
          notify.error(err instanceof Error ? err.message : 'Could not send reply.');
        }
        return;
      }
      await bridge.sendChatPrompt({
        text,
        mode: 'chat',
        thinking: 'auto',
        attachments: currentAttachments,
        ...(currentReply ? { replyTo: currentReply } : {}),
      });
      return;
    }

    // Durable iMessage-style send: persist to local outbox with Sending (clock) receipt,
    // then deliver via POST /v1/chat/send so network drops never produce error bubbles.
    const now = Date.now();
    const userId = crypto.randomUUID();
    const pendingReplyId = crypto.randomUUID();

    const userEntry: UserChatEntry = {
      id: userId,
      kind: 'user',
      text,
      at: now,
      source: 'text',
      ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
      ...(currentReply ? { replyTo: currentReply } : {}),
    };

    const outboxItem: OutboxChatMessage = {
      kind: 'message',
      id: userId,
      text: text || ATTACHMENT_ONLY_TEXT,
      at: now,
      ...(currentReply ? { replyTo: currentReply } : {}),
      ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
      mode: 'auto',
      attempts: 0,
      nextAttemptAt: 0,
    };

    setChatState((prev) => ({
      ...prev,
      entries: [...prev.entries, userEntry],
    }));

    receiptTrackerRef.current?.cancel();
    receiptMessageIdRef.current = userId;
    const tracker = trackReceipt({ messageId: userId, replyId: pendingReplyId, initialPhase: 'sending' }, (next) =>
      setChatState((prev) => ({ ...prev, receipt: next })),
    );
    receiptTrackerRef.current = tracker;

    const nextOutbox = [...webOutboxRef.current, outboxItem];
    webOutboxRef.current = nextOutbox;
    if (externalUser?.id) {
      saveWebOutbox(externalUser.id, nextOutbox);
    }
    flushWebOutboxRef.current(true);
  };

  const addImages = (images: ChatAttachment[]) =>
    setAttachments((prev) => [...prev, ...images].slice(0, MAX_CHAT_IMAGES));

  const addFiles = (files: File[]) => {
    void readChatImages(files, attachments.length).then(addImages);
    inputRef.current?.focus();
  };

  const handlePickImages = async () => {
    if (bridge) {
      const picked = await bridge.pickImageAttachments();
      if (picked.length > 0) {
        addImages(picked);
      }
      inputRef.current?.focus();
      return;
    }
    fileInputRef.current?.click();
  };

  const handleWebFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    addFiles(files);
  };

  const handleResumeTask = async (task: TaskChatEntry, message?: string) => {
    if (!task.taskId) return;
    try {
      await api(`/v1/tasks/${encodeURIComponent(task.taskId)}/resume`, {
        method: 'POST',
        body: JSON.stringify(message ? { message } : {}),
      });
      const nowTs = Date.now();
      const patch = (entry: TaskChatEntry): TaskChatEntry =>
        entry.taskId === task.taskId
          ? {
              ...entry,
              status: 'running',
              pauseKind: null,
              pauseMessage: null,
              pauseInputRequestId: null,
              updatedAt: nowTs,
            }
          : entry;
      setDesktopCloudTasks((prev) => prev.map(patch));
      setChatState((prev) => ({
        ...prev,
        entries: prev.entries.map((e) => (e.kind === 'task' ? patch(e) : e)),
      }));
      notify.success('Task resumed');
    } catch (err) {
      notify.error(err instanceof Error ? err.message : 'Could not resume task.');
    }
  };

  const handleInputResolved = (res: {
    request: InputRequestView;
    status: 'provided' | 'dismissed';
    names: string[];
    resumed?: boolean;
  }) => {
    setInputRequests((prev) => {
      const next = prev.filter((item) => item.id !== res.request.id);
      return [res.request, ...next].sort((a, b) => b.createdAt - a.createdAt);
    });
    if (res.request.taskId && res.resumed) {
      const nowTs = Date.now();
      const patch = (entry: TaskChatEntry): TaskChatEntry =>
        entry.taskId === res.request.taskId
          ? {
              ...entry,
              status: 'running',
              pauseKind: null,
              pauseMessage: null,
              pauseInputRequestId: null,
              updatedAt: nowTs,
            }
          : entry;
      setDesktopCloudTasks((prev) => prev.map(patch));
      setChatState((prev) => ({
        ...prev,
        entries: prev.entries.map((e) => (e.kind === 'task' ? patch(e) : e)),
      }));
    } else if (!res.request.taskId && res.status === 'provided' && !chatState.streamingEntryId) {
      // Automatically notify Eevee (with names/title only, never raw values) so it can immediately proceed.
      void handleSubmit(`I provided ${res.request.title}.`);
    }
  };

  const handleCancelTask = async (task: TaskChatEntry) => {
    if (bridge && chatState.entries.some((e) => e.kind === 'task' && e.id === task.id)) {
      await bridge.cancelChatTask(task.id);
      return;
    }
    try {
      await api(`/v1/tasks/${encodeURIComponent(task.taskId)}/cancel`, { method: 'POST', body: '{}' });
    } catch (err) {
      // Never show it as stopped when she may still be working.
      notify.error('Could not stop the task', {
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
      return;
    }
    const now = Date.now();
    const patch = (entry: TaskChatEntry): TaskChatEntry =>
      entry.id === task.id ? { ...entry, status: 'cancelled', finishedAt: now, updatedAt: now } : entry;
    setDesktopCloudTasks((prev) => prev.map(patch));
    setChatState((prev) => ({
      ...prev,
      entries: prev.entries.map((e) => (e.kind === 'task' ? patch(e) : e)),
    }));
  };

  const handleBubbleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const a = (event.target as HTMLElement).closest('a[data-external-href]') as HTMLAnchorElement | null;
      if (a?.dataset.externalHref) {
        event.preventDefault();
        if (bridge) {
          void bridge.openExternal(a.dataset.externalHref);
        } else {
          window.open(a.dataset.externalHref, '_blank', 'noopener,noreferrer');
        }
        return;
      }
      const btn = (event.target as HTMLElement).closest('button[data-copy-code]') as HTMLButtonElement | null;
      if (btn) {
        const code = btn.closest('.md-code-block')?.querySelector('code')?.textContent ?? '';
        void navigator.clipboard?.writeText(code);
        const prev = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => {
          btn.textContent = prev;
        }, 1200);
      }
    },
    [bridge],
  );

  const isSettingsView = activeSection !== 'chat';
  const connectionsAttention =
    mcpAuthRequired.length > 0
      ? `${mcpAuthRequired.map((c) => c.name).join(', ')} need${mcpAuthRequired.length === 1 ? 's' : ''} sign-in`
      : null;
  const handleMcpConnectionUpdated = useCallback((connection: McpConnection) => {
    setMcpConnections((prev) => {
      const exists = prev.some((c) => c.id === connection.id);
      const next = exists
        ? prev.map((c) => (c.id === connection.id ? connection : c))
        : [...prev, connection];
      queueMicrotask(() => publishMcpConnections(next));
      return next;
    });
  }, []);

  const chatPausedTasks = useMemo(() => {
    const pendingInputIds = new Set(
      inputRequests.filter((r) => r.status === 'pending').map((r) => r.id),
    );
    return tasks.filter(
      (t) =>
        t.status === 'paused' &&
        // Eevee already asked for this in a message, and the user answers it in the chat.
        t.pauseKind !== 'action' &&
        (!t.pauseInputRequestId || !pendingInputIds.has(t.pauseInputRequestId)),
    );
  }, [tasks, inputRequests]);

  return (
    <div
      className={`eevee-shell-root flex h-dvh w-full overflow-hidden ${
        'bg-[var(--canvas-bg)]'
      } ${isDesktop || isMobileWeb ? 'flex-col' : ''}`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleWebFileChange}
      />

      {/* Desktop: a transparent draggable title strip floats over the canvas (macOS traffic lights / Windows caption overlay sit in it),
          so content scrolls all the way up under the top fade; otherwise identical to web. */}
      {isDesktop ? (
        <div
          className={`app-drag fixed inset-x-0 top-0 z-10 select-none ${isWindowsDesktop ? 'h-11' : 'h-8'}`}
          aria-hidden="true"
        />
      ) : null}

      {/* Content canvas: the chat fills the page; Settings pages get horizontal tabs on top. */}
      <main className="flex min-h-0 min-w-0 flex-1">
        <div
          className={`relative flex h-full w-full flex-col overflow-hidden bg-[var(--canvas-bg)] ${
            isMobileWeb ? 'pt-[env(safe-area-inset-top)]' : ''
          }`}
        >
          {/* Non-chat shell (Settings): floating top tabs + Chat-identical top fade & blur */}
          <div className={isSettingsView ? 'relative flex min-h-0 flex-1 flex-col' : 'hidden'}>
            <div ref={settingsTopFadeRef} className="chat-top-fade settings-top-fade" aria-hidden="true">
              <FadeLayers />
            </div>

            <SectionTabs
              current={activeSection}
              connectionsAttention={connectionsAttention}
              onSelect={(section: AppNavSection) => selectSection(section)}
              windowChrome={isDesktop}
              windowsChrome={isWindowsDesktop}
            />

            {/* Embedded Settings sections (General / Connections / Vault) */}
            {settingsMounted && activeUser ? (
              <div className={isSettingsView ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
                <Suspense fallback={<div className="flex flex-1 items-center justify-center text-[13px] text-[var(--muted)]">Loading…</div>}>
                  <SettingsPage
                    user={activeUser}
                    scrollRef={settingsScrollRef}
                    onScrollTopChange={handleSettingsScrollTop}
                    embeddedSection={activeSection === 'chat' ? 'general' : activeSection}
                    onUserUpdated={(next) => {
                      if (isDesktop) setDesktopUser(next);
                      onUserUpdated?.(next);
                    }}
                    onSignedOut={() => {
                      if (isDesktop) {
                        setDesktopUser(null);
                        setSettingsMounted(false);
                        selectSection('chat');
                      }
                      onSignedOut?.();
                    }}
                  />
                </Suspense>
              </div>
            ) : isSettingsView && !activeUser ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                <MiniOrb size="sm" />
                <div className="text-[14px] font-medium text-[var(--ink)]">Sign in to Eevee</div>
                <div className="max-w-[300px] text-[12.5px] text-[var(--muted)]">
                  Sign in to manage Connections, Vault, and synced devices.
                </div>
                {bridge?.signInCloud ? (
                  <div className="mt-1 flex w-full max-w-[260px] flex-col gap-2">
                    {(
                      [
                        { id: 'apple', label: 'Continue with Apple' },
                        { id: 'google', label: 'Continue with Google' },
                        { id: 'github', label: 'Continue with GitHub' },
                      ] as const
                    ).map((provider) => (
                      <Button
                        key={provider.id}
                        variant="outline"
                        disabled={signingInCloud}
                        onClick={() => {
                          setSigningInCloud(true);
                          void bridge
                            .signInCloud?.(provider.id)
                            .then((res) => {
                              if (res && !res.ok && res.error && res.error !== 'Sign-in restarted.') {
                                notify.error('Sign-in failed', { description: res.error });
                              }
                            })
                            .finally(() => setSigningInCloud(false));
                        }}
                      >
                        {provider.label}
                      </Button>
                    ))}
                    <Button
                      variant="outline"
                      disabled={signingInCloud}
                      onClick={() => {
                        setSigningInCloud(true);
                        void bridge
                          .signInCloud?.()
                          .then((res) => {
                            if (res && !res.ok && res.error && res.error !== 'Sign-in restarted.') {
                              notify.error('Sign-in failed', { description: res.error });
                            }
                          })
                          .finally(() => setSigningInCloud(false));
                      }}
                    >
                      {signingInCloud ? 'Waiting for browser…' : 'Continue with email'}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Chat view */}
          {activeSection === 'chat' ? (
            <div className="chat-backdrop-surface relative flex min-h-0 flex-1 flex-col">
              <div ref={topFadeRef} className="chat-top-fade" aria-hidden="true">
                <FadeLayers />
              </div>

              {conversation.length > 0 && !voiceActive ? (
                <div
                  className="pointer-events-none absolute top-3.5 left-1/2 z-[6] flex -translate-x-1/2 items-center justify-center"
                  aria-hidden="true"
                >
                  <MiniOrb size="sm" />
                </div>
              ) : null}

              <div
                ref={viewportRef}
                onWheel={() => {
                  snapToBottomUntilRef.current = 0;
                }}
                onTouchStart={() => {
                  snapToBottomUntilRef.current = 0;
                }}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  updateEdgeFades(el, topFadeRef.current, bottomFadeRef.current, lastFadeRef.current);
                  chatSlide.settle(el, chatListRef.current);
                  if (performance.now() < snapToBottomUntilRef.current) {
                    return;
                  }
                  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
                  if (nearBottom !== stickToBottomRef.current) {
                    setStickToBottom(nearBottom);
                  }
                  if (el.scrollTop < 320 && hasMoreMessagesRef.current && !loadingOlderRef.current) {
                    void loadOlderMessages();
                  }
                }}
                className="flex min-h-0 flex-1 flex-col overflow-y-auto"
              >
                <div
                  ref={threadContentRef}
                  style={{ paddingBottom: composerHeight + (voiceActive ? 56 : 16) }}
                  // Clipped so the slide's offset below the last row never adds scroll room.
                  className="mx-auto flex min-h-full w-full max-w-[600px] shrink-0 flex-col [overflow-y:clip] px-3.5 pt-[72px] sm:px-6 sm:pt-[76px] md:max-w-[776px] md:px-[112px]"
                >
                  {conversation.length === 0 &&
                  chatPausedTasks.length === 0 ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-center">
                      <MiniOrb size="sm" />
                      <div className="text-[14px] font-medium text-[var(--ink)] opacity-75">
                        Ask Eevee anything
                      </div>
                    </div>
                  ) : (
                    <div ref={chatListRef} className="flex flex-col">
                      {loadingOlderMessages ? (
                        <div className="flex justify-center py-3 text-[12px] text-[var(--muted)] select-none">
                          Loading older messages…
                        </div>
                      ) : null}
                      {conversation.map((entry, idx) => {
                        const prev = idx > 0 ? conversation[idx - 1] : undefined;
                        const next = idx + 1 < conversation.length ? conversation[idx + 1] : undefined;
                        const at = timelineItemAt(entry);
                        // A long pause starts a new conversation: mark it with a centered time divider.
                        const newSession = !prev || at - timelineItemAt(prev) > SESSION_GAP_MS;
                        const nextStartsSession = !!next && timelineItemAt(next) - at > SESSION_GAP_MS;
                        const divider = newSession ? (
                          <div
                            key={`divider-${entry.id}`}
                            className={`chat-row flex justify-center text-[12px] text-[var(--muted)] tabular-nums select-none ${
                              !prev ? 'pt-1' : 'pt-6'
                            } ${entry.kind === 'call' ? 'pb-0' : 'pb-6'}`}
                          >
                            {formatSessionDivider(at)}
                          </div>
                        ) : null;

                        let row: ReactNode;
                        if (entry.kind === 'call') {
                          row = (
                            <CallBubble
                              key={entry.id}
                              entry={entry}
                              afterDivider={newSession}
                              beforeDivider={nextStartsSession}
                            />
                          );
                        } else if (entry.kind === 'task') {
                          const isRun = !newSession && isAssistantTimelineItem(prev);
                          const afterCall = prev?.kind === 'call' || newSession;
                          row = (
                            <TaskBubble
                              key={entry.id}
                              entry={entry}
                              isRun={isRun}
                              afterCall={afterCall}
                              onClick={(t) => setPreviewTaskId(t.id)}
                              onStop={(t) => handleCancelTask(t as TaskChatEntry)}
                            />
                          );
                        } else if (entry.kind === 'input_request' || entry.kind === 'mcp_request') {
                          const isRun = !newSession && isAssistantTimelineItem(prev);
                          const afterCall = prev?.kind === 'call' || newSession;
                          row = (
                            <div
                              key={entry.id}
                              className={`chat-row flex items-end ${
                                afterCall ? 'mt-0' : isRun ? 'mt-2' : 'mt-5'
                              }`}
                            >
                              {entry.kind === 'input_request' ? (
                                <InputRequestCard
                                  request={entry.request}
                                  onResolved={handleInputResolved}
                                  onOpenExternal={(url) => {
                                    if (bridge?.openExternal) void bridge.openExternal(url);
                                    else window.open(url, '_blank', 'noopener,noreferrer');
                                  }}
                                />
                              ) : (
                                <McpConnectCard
                                  request={entry.request}
                                  connections={mcpConnections}
                                  onConnectionUpdated={handleMcpConnectionUpdated}
                                />
                              )}
                            </div>
                          );
                        } else {
                          // Back-to-back messages from the same sender sit tight; a long pause already gets a divider.
                          const isRun =
                            !newSession &&
                            (entry.kind === 'user'
                              ? prev?.kind === 'user'
                              : isAssistantTimelineItem(prev));
                          const afterCall = prev?.kind === 'call' || newSession;
                          const prevMsg = prev && (prev.kind === 'user' || prev.kind === 'assistant') ? prev : undefined;
                          const replyLink = entry.replyTo ? replyConnectorMode(prevMsg, entry) : 'none';
                          const replyParentSide: 'left' | 'right' | null =
                            replyLink === 'adjacent' && prevMsg
                              ? prevMsg.kind === 'user'
                                ? 'right'
                                : 'left'
                              : replyLink === 'quoted' && entry.replyTo
                                ? entry.replyTo.role === 'user'
                                  ? 'right'
                                  : 'left'
                                : null;
                          const threadCount =
                            entry.replyTo && threadMeta.lastReplyIndex.get(entry.replyTo.id) === idx
                              ? (threadMeta.counts.get(entry.replyTo.id) ?? 0)
                              : 0;
                          const openExisting = entry.replyTo
                            ? () => openReplyThread(entry, false)
                            : undefined;
                          const startReply = () => openReplyThread(entry, true);
                          row =
                            entry.kind === 'user' ? (
                              <UserBubble
                                key={entry.id}
                                entry={entry}
                                isRun={isRun}
                                afterCall={afterCall}
                                replyLink={replyLink}
                                replyParentSide={replyParentSide}
                                threadCount={threadCount}
                                {...(receipt?.messageId === entry.id ? { receipt: receipt.phase } : {})}
                                onOpenThread={openExisting}
                                onReply={startReply}
                                {...(bridge ? {} : { onHold: holdMessage })}
                              />
                            ) : (
                              <AssistantBubble
                                key={entry.id}
                                entry={entry}
                                isRun={isRun}
                                afterCall={afterCall}
                                replyLink={replyLink}
                                replyParentSide={replyParentSide}
                                threadCount={threadCount}
                                onOpenThread={openExisting}
                                onReply={startReply}
                                onBubbleClick={handleBubbleClick}
                                {...(bridge ? {} : { onHold: holdMessage })}
                              />
                            );
                        }
                        return divider ? (
                          <Fragment key={`session-${entry.id}`}>
                            {divider}
                            {row}
                          </Fragment>
                        ) : (
                          row
                        );
                      })}

                      {chatPausedTasks.length > 0 ? (
                        <div className="mt-2 flex flex-col gap-2">
                          {chatPausedTasks.map((task) => (
                            <div key={task.id} className="chat-row flex items-end">
                              <PausedTaskCard
                                taskId={task.taskId}
                                title={task.title}
                                description={task.description}
                                pauseKind={task.pauseKind}
                                pauseMessage={task.pauseMessage}
                                onResume={(msg) => handleResumeTask(task, msg)}
                                onCancel={() => handleCancelTask(task)}
                                {...(taskHasScreen(task) ? { onView: () => setPreviewTaskId(task.id) } : {})}
                              />
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>

              <ScrollToBottomButton
                active={!stickToBottom && conversation.length > 0 && !voiceActive}
                bottomOffset={composerHeight + 12}
                onClick={() => {
                  const el = viewportRef.current;
                  if (!el) return;
                  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
                  el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'instant' : 'smooth' });
                }}
              />

              <div
                ref={composerWrapRef}
                className="pointer-events-none absolute inset-x-0 bottom-0 z-10 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-5"
              >
                <div
                  ref={bottomFadeRef}
                  className={`chat-bottom-fade ${voiceActive ? 'chat-bottom-fade-call' : ''}`}
                  aria-hidden="true"
                >
                  <FadeLayers />
                </div>
                <div
                  aria-hidden={!voiceActive}
                  className={`pointer-events-none absolute bottom-full left-1/2 z-[1] mb-4 -translate-x-1/2 transition-[transform,opacity] duration-240 ease-[var(--ease-out)] motion-reduce:transition-none ${
                    voiceActive ? 'translate-y-0 scale-100 opacity-100' : 'translate-y-3 scale-90 opacity-0'
                  }`}
                >
                  <button
                    type="button"
                    data-testid="voice-call-orb"
                    onClick={handleToggleMute}
                    disabled={chatState.voicePhase !== 'live'}
                    tabIndex={voiceActive ? 0 : -1}
                    title={chatState.voiceMuted ? 'Unmute' : 'Mute'}
                    aria-label={chatState.voiceMuted ? 'Unmute' : 'Mute'}
                    aria-pressed={chatState.voiceMuted}
                    className={`cursor-pointer rounded-full border-0 bg-transparent p-0 transition-[transform,opacity] duration-200 ease-[var(--ease-out)] active:enabled:scale-[0.96] disabled:cursor-default ${
                      voiceActive ? 'pointer-events-auto' : 'pointer-events-none'
                    } ${chatState.voicePhase === 'live' && !chatState.voiceMuted ? 'opacity-100' : 'opacity-60'}`}
                  >
                    <MiniOrb size="call" live={voiceActive && chatState.voicePhase === 'live' && !chatState.voiceMuted} />
                  </button>
                </div>
                <div className="pointer-events-auto relative z-[1] mx-auto w-full max-w-[600px] px-3 sm:px-6">
                  {billing && !billing.active ? (
                    <div className={`${CHAT_CARD_SURFACE_CLASS} flex items-center justify-between gap-4 px-4 py-3.5`}>
                      <div className="min-w-0 flex-1">
                        <div className="text-[14px] font-medium text-[var(--text)]">
                          {billing.status === 'past_due' ? 'Payment issue on your Eevee plan' : 'Subscribe to Eevee · $29/mo'}
                        </div>
                        <div className="text-[12.5px] text-[var(--muted)] truncate">
                          {billing.status === 'past_due'
                            ? 'Update your billing method to continue hosted chat, voice, and cloud tasks.'
                            : 'Hosted chat, live voice, and your dedicated cloud machine — no API keys needed.'}
                        </div>
                      </div>
                      <Button
                        variant="primary"
                        disabled={billingActionBusy}
                        onClick={() => void handleOpenCheckout()}
                      >
                        {billingActionBusy
                          ? 'Opening…'
                          : billing.status === 'past_due'
                            ? 'Update billing'
                            : 'Subscribe'}
                      </Button>
                    </div>
                  ) : billing && !billing.canUseHosted ? (
                    <div className={`${CHAT_CARD_SURFACE_CLASS} flex items-center justify-between gap-4 px-4 py-3.5`}>
                      <div className="min-w-0 flex-1">
                        <div className="text-[14px] font-medium text-[var(--text)]">
                          Monthly allowance reached
                        </div>
                        <div className="text-[12.5px] text-[var(--muted)] truncate">
                          {billing.currentPeriodEnd
                            ? `Your allowance resets on ${new Date(billing.currentPeriodEnd).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.`
                            : 'Your allowance resets on your next billing cycle.'}
                        </div>
                      </div>
                      <Button disabled={billingActionBusy} onClick={() => void handleOpenCheckout()}>
                        Manage billing
                      </Button>
                    </div>
                  ) : (
                    <ComposerCard
                      inputRef={inputRef}
                      value={draft}
                      onChange={setDraft}
                      attachments={attachments}
                      onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
                      onPickImages={() => void handlePickImages()}
                      onAddImages={addImages}
                      onSubmit={() => void handleSubmit()}
                      autoFocus={!isMobileWeb}
                      trailing={
                        voiceActive ? (
                          <button
                            type="button"
                            data-testid="composer-end-call-button"
                            onClick={handleToggleCall}
                            title="End call"
                            aria-label="End call"
                            className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--danger-bg)] text-[var(--danger-fg)] transition-[background-color,transform] duration-150 hover:bg-[var(--danger-hover)] active:scale-[0.96]"
                          >
                            <IconCall size={19} className="rotate-[135deg]" aria-hidden="true" />
                          </button>
                        ) : null
                      }
                    />
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </main>

      {heldMessage ? (
        <MessageMenu
          held={{
            bubble: heldMessage.bubble,
            side: heldMessage.entry.kind === 'user' ? 'right' : 'left',
            at: heldMessage.entry.at,
          }}
          onReply={() => {
            const target = heldMessage.entry;
            const bubble = heldMessage.bubble;
            closeMessageMenu();
            openReplyThread(target, true, bubble);
          }}
          onCopy={() => {
            const { kind, text } = heldMessage.entry;
            void navigator.clipboard.writeText(messageCopyText(kind, text)).catch(() => undefined);
            closeMessageMenu();
          }}
          onClose={closeMessageMenu}
        />
      ) : null}

      {/* An open thread takes the drop into its own composer. */}
      {activeThread ? null : (
        <ImageDropZone enabled={activeSection === 'chat'} onDrop={addFiles} />
      )}

      {activeThread ? (
        <ReplyThreadOverlay
          thread={activeThread}
          entries={conversation.filter(
            (e): e is UserChatEntry | AssistantChatEntry => e.kind === 'user' || e.kind === 'assistant',
          )}
          receipt={receipt}
          isDesktop={isDesktop}
          alignCloseLeft={isWindowsDesktop}
          onSend={(text, atts, root) => {
            void handleSubmit(text, atts, root);
          }}
          onBubbleClick={handleBubbleClick}
          onClose={() => setActiveThread(null)}
        />
      ) : null}

      {/* Same nav on web and desktop (mirrored to top-left on Windows for native top-right caption buttons). */}
      <AppNav
        current={activeSection}
        connectionsAttention={connectionsAttention}
        user={activeUser}
        onSelect={(section: AppNavSection) => selectSection(section)}
        onPrefetchSettings={() => {
          void loadSettingsPage();
        }}
        windowChrome={isDesktop}
        align={isWindowsDesktop ? 'left' : 'right'}
        accessory={
          <>
            {isDesktop && updateStatus && (updateStatus.phase === 'downloading' || updateStatus.phase === 'installing') ? (
              <span
                title={
                  updateStatus.phase === 'downloading' && updateStatus.percent > 0
                    ? `Downloading Eevee v${updateStatus.version} (${updateStatus.percent}%)`
                    : `Updating Eevee to v${updateStatus.version}…`
                }
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--sidebar-item-active)] px-3 text-[12px] font-medium text-[var(--muted)] tabular-nums"
              >
                <IconArrowRotateClockwise size={13} aria-hidden="true" className="animate-spin" />
                {updateStatus.phase === 'downloading' && updateStatus.percent > 0
                  ? `Updating ${updateStatus.percent}%`
                  : 'Updating…'}
              </span>
            ) : isDesktop && updateStatus && (updateStatus.phase === 'downloaded' || updateStatus.phase === 'available') ? (
              <button
                type="button"
                onClick={() => void bridge?.installOrOpenUpdate?.()}
                title={
                  updateStatus.phase === 'downloaded'
                    ? `Restart to update to v${updateStatus.version}`
                    : `Update to v${updateStatus.version}`
                }
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-[#007AFF] px-3 text-[12px] font-medium text-white transition-colors hover:bg-[#0066E5] active:scale-[0.97]"
              >
                <IconArrowDown size={13} aria-hidden="true" />
                Update
              </button>
            ) : null}
            {activeSection === 'chat' ? (
              voiceActive ? (
                <button
                  type="button"
                  data-testid="header-call-button"
                  onClick={handleToggleMute}
                  disabled={chatState.voicePhase !== 'live'}
                  title={chatState.voiceMuted ? 'Unmute' : 'Mute'}
                  aria-label={chatState.voiceMuted ? 'Unmute' : 'Mute'}
                  aria-pressed={chatState.voiceMuted}
                  className={`inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 transition-[background-color,color,transform] duration-150 active:enabled:scale-[0.96] disabled:cursor-default disabled:opacity-50 ${
                    chatState.voiceMuted
                      ? 'bg-[var(--send-bg)] text-[var(--send-fg)] hover:enabled:bg-[var(--send-hover)]'
                      : 'bg-[var(--user-avatar-bg)] text-[var(--muted)] hover:enabled:bg-[color-mix(in_srgb,var(--user-avatar-bg),var(--ink)_6%)] hover:enabled:text-[var(--ink)]'
                  }`}
                >
                  {chatState.voiceMuted ? (
                    <IconMicrophoneOff size={19} aria-hidden="true" />
                  ) : (
                    <IconMicrophone size={19} aria-hidden="true" />
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="header-call-button"
                  onClick={handleToggleCall}
                  title="Call Eevee"
                  aria-label="Call Eevee"
                  className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--user-avatar-bg)] text-[var(--muted)] transition-[background-color,color,transform] duration-150 hover:bg-[color-mix(in_srgb,var(--user-avatar-bg),var(--ink)_6%)] hover:text-[var(--ink)] active:scale-[0.96]"
                >
                  <IconCall size={19} aria-hidden="true" />
                </button>
              )
            ) : null}
          </>
        }
      />

      {previewTask ? (
        <Suspense fallback={null}>
          <TaskPreviewModal
            task={previewTask}
            onClose={() => setPreviewTaskId(null)}
            onStop={() => handleCancelTask(previewTask)}          />
        </Suspense>
      ) : null}
    </div>
  );
}
