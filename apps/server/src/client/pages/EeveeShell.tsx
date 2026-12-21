import { IconBrain } from '@central-icons-react/round-filled-radius-2-stroke-2/IconBrain';
import { IconCall } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCall';
import { IconChecklist } from '@central-icons-react/round-filled-radius-2-stroke-2/IconChecklist';
import { IconKeyhole2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconKeyhole2';
import { IconPuzzle } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPuzzle';
import { IconArrowDown } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowDown';
import { IconArrowLeft } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowLeft';
import { IconArrowRotateClockwise } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowRotateClockwise';
import { IconChevronDownMedium } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconChevronDownMedium';
import { IconChevronTopMedium } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconChevronTopMedium';
import { IconMagnifyingGlass2 } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconMagnifyingGlass2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deriveTaskTitle,
  type ConfirmationRequest,
  type InputRequestView,
  type TaskArtifactSummary,
  type TaskPauseKind,
  type TaskStep,
  type TaskUpdateItem,
  type TaskUsage,
} from '@eevee/shared';
import {
  api,
  streamWebChat,
  type ChatAttachment,
  type CloudTaskSummary,
  type McpConnection,
  type SessionUser,
  type SyncedChatMessage,
} from '../api.js';
import { ComposerCard } from '../components/ComposerCard.js';
import { MCP_CONNECTIONS_UPDATED_EVENT, publishMcpConnections } from '../components/ConnectionsSection.js';
import { InputRequestCard } from '../components/InputRequestCard.js';
import { MiniOrb } from '../components/MiniOrb.js';
import { PausedTaskCard } from '../components/PausedTaskCard.js';
import { Button, RowDivider, SettingsCard, SettingsSection, StatusDot, UserAvatar } from '../components/SettingsKit.js';
import { TaskDetailView } from '../components/TaskDetailView.js';
import { notify } from '../components/Toast.js';
import { renderChatText } from '../lib/chat-markdown.js';
import { SettingsPage, type SettingsTab } from './SettingsPage.js';

type TaskStatus = 'queued' | 'provisioning' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

interface UserChatEntry {
  id: string;
  kind: 'user';
  text: string;
  at: number;
  source?: 'text' | 'voice';
  attachments?: ChatAttachment[];
}

interface AssistantChatEntry {
  id: string;
  kind: 'assistant';
  text: string;
  at: number;
  source?: 'text' | 'voice' | 'proactive';
  meta?: SyncedChatMessage['meta'];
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
  activeTaskIds: string[];
  voicePhase: 'idle' | 'connecting' | 'live' | 'error';
  voiceMuted: boolean;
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
  }>;
  getChatState(): Promise<DesktopChatSnapshot>;
  sendChatPrompt(input: {
    text: string;
    mode: 'chat' | 'task';
    thinking: 'auto' | 'fast' | 'deep';
    attachments?: ChatAttachment[];
  }): Promise<void>;
  stopChatStream(): Promise<void>;
  cancelChatTask(entryId: string): Promise<void>;
  deleteChatEntry?(entryId: string): Promise<void>;
  pickImageAttachments(): Promise<ChatAttachment[]>;
  openExternal(url: string): Promise<void>;
  toggleTalk(): void;
  toggleMute(): void;
  decide(confirmationId: string, decision: 'approved' | 'denied'): Promise<{ executed: boolean }>;
  installOrOpenUpdate?(): Promise<void>;
  signInCloud?(): Promise<{ ok: boolean; error?: string }>;
  signOutCloud?(): Promise<void>;
  onChatUpdated(handler: (state: DesktopChatSnapshot) => void): () => void;
  onComposerFocus(handler: (opts?: { expandHistory?: boolean }) => void): () => void;
  onChatDraft(handler: (draft: { text: string; attachments: ChatAttachment[] }) => void): () => void;
  onConfirmation(handler: (request: ConfirmationRequest) => void): () => void;
  onApiKeyChanged(handler: () => void): () => void;
  onUpdateStatus?(handler: (status: DesktopUpdateStatus) => void): () => void;
  onOpenSettings?(handler: (tab?: SettingsTab) => void): () => void;
}

type ActiveSection = 'chat' | 'tasks' | SettingsTab;

function getDesktopBridge(): DesktopBridge | undefined {
  return (window as unknown as { granola?: DesktopBridge }).granola;
}

function getInitialSection(): ActiveSection {
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/tasks') return 'tasks';
  if (path === '/connections') return 'connections';
  if (path === '/vault') return 'vault';
  if (path === '/memory') return 'memory';
  if (path === '/settings') return 'general';

  const params = new URLSearchParams(window.location.search);
  const tab = params.get('tab');
  if (tab === 'tasks' || tab === 'connections' || tab === 'vault' || tab === 'memory' || tab === 'general') {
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

function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatSidebarDate(ms: number): string {
  const date = new Date(ms);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return formatTimestamp(ms);

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return 'Yesterday';
  }
  const diffDays = Math.floor((now.getTime() - date.getTime()) / 86_400_000);
  if (diffDays < 7) {
    return date.toLocaleDateString([], { weekday: 'long' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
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

function taskStatusLabel(status: TaskStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'provisioning':
      return 'Starting';
    case 'running':
      return 'Running';
    case 'paused':
      return 'Waiting';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

const TIME_RUN_GAP_MS = 20 * 60_000;
const LEGACY_VOICE_CALL_GAP_MS = 3 * 60_000;

function formatDurationMs(durationMs: number): string {
  const secs = Math.max(0, Math.round(durationMs / 1000));
  if (secs < 60) return `${secs} ${secs === 1 ? 'sec' : 'secs'}`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  const minLabel = `${mins} ${mins === 1 ? 'min' : 'mins'}`;
  return rem > 0 ? `${minLabel} ${rem}s` : minLabel;
}

function formatCallDuration(startedAt: number, endedAt?: number): string {
  return formatDurationMs((endedAt ?? Date.now()) - startedAt);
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

type TimelineItem = UserChatEntry | AssistantChatEntry | CallChatEntry;

/**
 * Builds the chat timeline, keeping native `call` entries as WhatsApp-style call bubbles
 * and automatically folding legacy consecutive `source === 'voice'` bubbles into call cards.
 */
function buildTimelineItems(entries: AnyChatEntry[]): TimelineItem[] {
  const out: TimelineItem[] = [];
  let legacyCall: CallChatEntry | null = null;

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
      out.push(entry);
      continue;
    }
    if (entry.kind !== 'user' && entry.kind !== 'assistant') {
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
  return merged;
}

export interface EeveeShellProps {
  /** Provided on web when authenticated; on desktop populated from `window.granola.bootstrap()`. */
  user: SessionUser | null;
  onUserUpdated?: (user: SessionUser) => void;
  onSignedOut?: () => void;
}

const MOBILE_WEB_QUERY = '(max-width: 767px)';

/**
 * Unified Eevee app shell shared by both Web (`eevee.work`) and Desktop (Electron/Tauri).
 * - Desktop app can switch between left sidebar and collapsed top rail.
 * - Web uses left sidebar on wide screens and is always in top-rail mode on mobile viewports.
 * - Right (or bottom in top rail mode) inset rounded canvas: Chat thread, Task detail, or full Settings sections.
 */
export function EeveeShell({ user: externalUser, onUserUpdated, onSignedOut }: EeveeShellProps) {
  const bridge = getDesktopBridge();
  const isDesktop = Boolean(bridge);

  const [desktopUser, setDesktopUser] = useState<SessionUser | null>(null);
  const [desktopPlatform, setDesktopPlatform] = useState<string>('');
  const [desktopCloudTasks, setDesktopCloudTasks] = useState<TaskChatEntry[]>([]);
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus | null>(null);
  const [signingInCloud, setSigningInCloud] = useState(false);

  const activeUser = isDesktop ? desktopUser : externalUser;
  const isMacDesktop = isDesktop && (desktopPlatform === 'darwin' || /Mac/i.test(navigator.platform));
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

  const [chatState, setChatState] = useState<DesktopChatSnapshot>({
    entries: [],
    streamingEntryId: null,
    activeTaskIds: [],
    voicePhase: 'idle',
    voiceMuted: false,
  });
  const [pendingConfirmations, setPendingConfirmations] = useState<ConfirmationRequest[]>([]);
  const [inputRequests, setInputRequests] = useState<InputRequestView[]>([]);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSection, setActiveSection] = useState<ActiveSection>(getInitialSection);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [composerHeight, setComposerHeight] = useState(76);
  const [settingsMounted, setSettingsMounted] = useState(() => {
    const initial = getInitialSection();
    return initial !== 'chat' && initial !== 'tasks';
  });

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const threadContentRef = useRef<HTMLDivElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const webAbortRef = useRef<AbortController | null>(null);
  const stickToBottomRef = useRef(true);
  stickToBottomRef.current = stickToBottom;
  const [mcpAuthRequired, setMcpAuthRequired] = useState<McpConnection[]>([]);
  const notifiedMcpAuthIdsRef = useRef<Set<string>>(new Set());
  const lastMcpVerifyAtRef = useRef<number>(0);

  const conversation = useMemo(
    () => buildTimelineItems(chatState.entries),
    [chatState.entries],
  );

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

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return tasks;
    return tasks.filter(
      (task) =>
        task.description.toLowerCase().includes(q) ||
        (task.output && task.output.toLowerCase().includes(q)) ||
        taskStatusLabel(task.status).toLowerCase().includes(q),
    );
  }, [tasks, searchQuery]);

  const selectedTask = useMemo(
    () => (selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [tasks, selectedTaskId],
  );

  const voiceActive = chatState.voicePhase === 'live' || chatState.voicePhase === 'connecting';

  const selectSection = useCallback(
    (next: ActiveSection) => {
      setSelectedTaskId(null);
      setActiveSection(next);
      if (next !== 'chat' && next !== 'tasks') {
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

  // Sync theme on mount
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get('theme') ?? localStorage.getItem('eevee.theme');
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.dataset.theme = theme;
    }
  }, []);

  // Automatically monitor connected MCP servers so expired/revoked sessions surface immediately.
  useEffect(() => {
    if (!activeUser) {
      setMcpAuthRequired([]);
      notifiedMcpAuthIdsRef.current.clear();
      return;
    }

    let cancelled = false;
    let inFlight = false;

    const applyConnections = (list: McpConnection[], newlyAuthRequired: McpConnection[] = []) => {
      if (cancelled) return;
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

    void runVerify(0);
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
      if (activeSection === 'chat' && !selectedTaskId) {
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
        setDesktopPlatform(boot.platform ?? '');
        if (boot.updateStatus) {
          setUpdateStatus(boot.updateStatus);
        }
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
      setSelectedTaskId(null);
      setActiveSection('chat');
      requestAnimationFrame(() => inputRef.current?.focus());
    });
    const offDraft = bridge.onChatDraft((d) => {
      setSelectedTaskId(null);
      setActiveSection('chat');
      setDraft(d.text);
      setAttachments([...d.attachments]);
      setTimeout(() => inputRef.current?.focus(), 20);
    });
    const offConfirm = bridge.onConfirmation((req) => {
      setPendingConfirmations((prev) => (prev.some((x) => x.id === req.id) ? prev : [...prev, req]));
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
      offConfirm();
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

  // Web mode: load synced chat history + cloud tasks from D1 and subscribe to live updates
  const webDeviceIdRef = useRef<string>('');
  if (!webDeviceIdRef.current) {
    webDeviceIdRef.current = `web-${crypto.randomUUID()}`;
  }

  useEffect(() => {
    if (bridge || !externalUser) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let pingTimer: number | null = null;
    let reconnectTimer: number | null = null;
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
              ...(m.error ? { error: m.error } : {}),
            }
          : {
              id: m.id,
              kind: 'user' as const,
              text: m.text,
              at: m.at,
              source: m.source === 'voice' ? 'voice' : 'text',
            };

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

    const loadWebState = async () => {
      const [msgRes, taskRes, inputRes] = await Promise.all([
        api<{ messages?: SyncedChatMessage[] }>('/v1/chat/messages?limit=200').catch(() => ({ messages: [] })),
        api<{ tasks?: CloudTaskSummary[] }>('/v1/tasks?limit=30').catch(() => ({ tasks: [] })),
        api<{ inputs?: InputRequestView[] }>('/v1/inputs').catch(() => ({ inputs: [] })),
      ]);
      if (cancelled) return;

      const msgEntries: AnyChatEntry[] = (msgRes.messages ?? []).map(toEntry);
      const taskEntries: TaskChatEntry[] = (taskRes.tasks ?? []).map(mapCloudTaskSummary);
      if (Array.isArray(inputRes.inputs)) {
        setInputRequests(inputRes.inputs);
      }

      setChatState((prev) => ({
        ...prev,
        entries: mergeEntries(
          prev.entries.filter((e) => e.kind === 'assistant' && e.streaming),
          [...msgEntries, ...taskEntries],
        ),
      }));
    };

    const refreshWebTasks = async () => {
      const taskRes = await api<{ tasks?: CloudTaskSummary[] }>('/v1/tasks?limit=30').catch(() => ({ tasks: [] }));
      if (cancelled) return;
      const taskEntries: TaskChatEntry[] = (taskRes.tasks ?? []).map(mapCloudTaskSummary);
      setChatState((prev) => ({
        ...prev,
        entries: mergeEntries(prev.entries, taskEntries),
      }));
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
        const isReconnect = connectedOnce;
        connectedOnce = true;
        reconnectAttempt = 0;
        if (isReconnect) {
          void loadWebState();
        }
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
        if (data.type === 'chat.upsert' && Array.isArray(data.messages)) {
          const incoming = (data.messages as SyncedChatMessage[])
            .filter((m) => m && typeof m.id === 'string' && typeof m.at === 'number')
            .map(toEntry);
          if (incoming.length > 0) {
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
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    void loadWebState();
    connectWs();

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (ws) {
        try {
          ws.close(1000, 'unmount');
        } catch {}
      }
    };
  }, [bridge, externalUser]);

  // Keep chat scrolled to bottom when stickToBottom is active
  useEffect(() => {
    const el = viewportRef.current;
    if (activeSection === 'chat' && !selectedTask && stickToBottom && el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [conversation, pendingConfirmations, inputRequests, tasks, stickToBottom, selectedTask, composerHeight, activeSection]);

  // Observe composer + thread content size for dynamic bottom padding & auto-scroll
  useEffect(() => {
    if (activeSection !== 'chat' || selectedTask) return;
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
        viewport.scrollTop = viewport.scrollHeight;
      }
    });

    ro.observe(viewport);
    if (content) ro.observe(content);
    if (composerWrap) ro.observe(composerWrap);

    return () => ro.disconnect();
  }, [activeSection, selectedTask]);

  const handleStopStream = useCallback(() => {
    if (bridge) {
      void bridge.stopChatStream();
      return;
    }
    webAbortRef.current?.abort();
    webAbortRef.current = null;
  }, [bridge]);

  const handleSubmit = async (overrideText?: string) => {
    const text = (overrideText !== undefined ? overrideText : draft).trim();
    const currentAttachments = overrideText !== undefined ? [] : [...attachments];
    if (!text && currentAttachments.length === 0) return;

    if (overrideText === undefined) {
      setDraft('');
      setAttachments([]);
    }
    setStickToBottom(true);

    if (bridge) {
      await bridge.sendChatPrompt({
        text,
        mode: 'chat',
        thinking: 'auto',
        attachments: currentAttachments,
      });
      return;
    }

    // Web streaming via /v1/chat/stream + D1 persistence
    webAbortRef.current?.abort();
    const controller = new AbortController();
    webAbortRef.current = controller;

    const now = Date.now();
    const userId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();

    const userEntry: UserChatEntry = {
      id: userId,
      kind: 'user',
      text,
      at: now,
      source: 'text',
      ...(currentAttachments.length > 0 ? { attachments: currentAttachments } : {}),
    };
    const assistantEntry: AssistantChatEntry = {
      id: assistantId,
      kind: 'assistant',
      text: '',
      at: now + 1,
      source: 'text',
      streaming: true,
    };

    const historyForModel = [
      ...conversation
        .filter(
          (e): e is UserChatEntry | AssistantChatEntry =>
            e.kind === 'user' || (e.kind === 'assistant' && !e.error && !e.streaming && Boolean(e.text.trim())),
        )
        .slice(-19)
        .map((e) => ({
          role: (e.kind === 'assistant' ? 'model' : 'user') as 'user' | 'model',
          text: e.text,
          ...(e.kind === 'user' && e.attachments?.length
            ? {
                attachments: e.attachments.map((att) => ({
                  mimeType: att.mimeType,
                  dataBase64: att.dataBase64,
                })),
              }
            : {}),
        })),
      {
        role: 'user' as const,
        text,
        ...(currentAttachments.length > 0
          ? {
              attachments: currentAttachments.map((att) => ({
                mimeType: att.mimeType,
                dataBase64: att.dataBase64,
              })),
            }
          : {}),
      },
    ];

    setChatState((prev) => ({
      ...prev,
      entries: [...prev.entries, userEntry, assistantEntry],
      streamingEntryId: assistantId,
    }));

    // Persist & broadcast the user prompt immediately so desktop sees it live.
    void api('/v1/chat/messages', {
      method: 'POST',
      headers: { 'x-eevee-device-id': webDeviceIdRef.current },
      body: JSON.stringify({
        messages: [{ id: userId, role: 'user', text: text || '[attachment]', source: 'text', at: now }],
      }),
    }).catch(() => undefined);

    let accumulated = '';
    try {
      await streamWebChat(
        { messages: historyForModel, mode: 'auto' },
        (delta, meta) => {
          if (delta) accumulated += delta;
          if (meta?.inputRequests?.length) {
            setInputRequests((prev) => {
              const byId = new Map<string, InputRequestView>();
              for (const item of prev) byId.set(item.id, item);
              for (const req of meta.inputRequests) byId.set(req.id, req);
              return Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt);
            });
          }
          setChatState((prev) => {
            let entries = prev.entries.map((entry) =>
              entry.id === assistantId && entry.kind === 'assistant'
                ? { ...entry, text: accumulated }
                : entry,
            );
            if (meta?.startedTasks?.length) {
              const nowTs = Date.now();
              for (const t of meta.startedTasks) {
                if (!entries.some((e) => e.kind === 'task' && e.taskId === t.taskId)) {
                  entries = [
                    ...entries,
                    {
                      id: `task-${t.taskId}`,
                      kind: 'task',
                      taskId: t.taskId,
                      description: t.description,
                      target: t.target,
                      status: mapTaskStatus(t.status),
                      createdAt: nowTs,
                      updatedAt: nowTs,
                    },
                  ];
                }
              }
            }
            return { ...prev, entries };
          });
        },
        controller.signal,
      );

      const replyAt = Date.now();
      setChatState((prev) => ({
        ...prev,
        streamingEntryId: prev.streamingEntryId === assistantId ? null : prev.streamingEntryId,
        entries: prev.entries.map((entry) =>
          entry.id === assistantId && entry.kind === 'assistant'
            ? { ...entry, text: accumulated, streaming: false }
            : entry,
        ),
      }));

      void api('/v1/chat/messages', {
        method: 'POST',
        headers: { 'x-eevee-device-id': webDeviceIdRef.current },
        body: JSON.stringify({
          messages: [
            { id: userId, role: 'user', text: text || '[attachment]', source: 'text', at: now },
            ...(accumulated.trim()
              ? [{ id: assistantId, role: 'assistant', text: accumulated, source: 'text', at: replyAt }]
              : []),
          ],
        }),
      }).catch(() => undefined);
    } catch (err) {
      const aborted = controller.signal.aborted;
      const errMsg = err instanceof Error ? err.message : String(err);
      setChatState((prev) => ({
        ...prev,
        streamingEntryId: prev.streamingEntryId === assistantId ? null : prev.streamingEntryId,
        entries: prev.entries.map((entry) =>
          entry.id === assistantId && entry.kind === 'assistant'
            ? {
                ...entry,
                streaming: false,
                ...(aborted ? {} : { error: errMsg }),
              }
            : entry,
        ),
      }));
    } finally {
      if (webAbortRef.current === controller) {
        webAbortRef.current = null;
      }
    }
  };

  const handlePickImages = async () => {
    if (bridge) {
      const picked = await bridge.pickImageAttachments();
      if (picked.length > 0) {
        setAttachments((prev) => [...prev, ...picked].slice(0, 6));
      }
      inputRef.current?.focus();
      return;
    }
    fileInputRef.current?.click();
  };

  const handleWebFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []).slice(0, 6);
    event.target.value = '';
    for (const file of files) {
      if (!file.type.startsWith('image/') || file.size > 8 * 1024 * 1024) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const comma = result.indexOf(',');
        if (comma === -1) return;
        setAttachments((prev) =>
          [
            ...prev,
            {
              id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: file.name || 'Image',
              mimeType: file.type,
              dataBase64: result.slice(comma + 1),
              kind: 'image' as const,
            },
          ].slice(0, 6),
        );
      };
      reader.readAsDataURL(file);
    }
    inputRef.current?.focus();
  };

  const handlePauseTask = async (task: TaskChatEntry) => {
    if (!task.taskId) return;
    try {
      await api(`/v1/tasks/${encodeURIComponent(task.taskId)}/pause`, { method: 'POST', body: '{}' });
      const nowTs = Date.now();
      const patch = (entry: TaskChatEntry): TaskChatEntry =>
        entry.taskId === task.taskId
          ? {
              ...entry,
              status: 'paused',
              pauseKind: 'user',
              pauseMessage: 'Paused by you. Resume whenever you are ready.',
              pausedAt: nowTs,
              updatedAt: nowTs,
            }
          : entry;
      setDesktopCloudTasks((prev) => prev.map(patch));
      setChatState((prev) => ({
        ...prev,
        entries: prev.entries.map((e) => (e.kind === 'task' ? patch(e) : e)),
      }));
    } catch (err) {
      notify.error(err instanceof Error ? err.message : 'Could not pause task.');
    }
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
    if (bridge) {
      const isLocalEntry = chatState.entries.some((e) => e.kind === 'task' && e.id === task.id);
      if (isLocalEntry) {
        await bridge.cancelChatTask(task.id);
        return;
      }
      if (task.taskId) {
        await api(`/v1/tasks/${encodeURIComponent(task.taskId)}/cancel`, { method: 'POST', body: '{}' }).catch(
          () => undefined,
        );
        setDesktopCloudTasks((prev) =>
          prev.map((entry) =>
            entry.id === task.id
              ? { ...entry, status: 'cancelled', finishedAt: Date.now(), updatedAt: Date.now() }
              : entry,
          ),
        );
      }
      return;
    }
    await api(`/v1/tasks/${encodeURIComponent(task.taskId)}/cancel`, { method: 'POST', body: '{}' }).catch(
      () => undefined,
    );
    setChatState((prev) => ({
      ...prev,
      entries: prev.entries.map((entry) =>
        entry.id === task.id && entry.kind === 'task'
          ? { ...entry, status: 'cancelled', finishedAt: Date.now(), updatedAt: Date.now() }
          : entry,
      ),
    }));
  };

  const renderCallBubble = (entry: CallChatEntry) => {
    const isLive = entry.status === 'active';
    const callCount = entry.callCount ?? 1;
    const tooltip =
      !isLive && callCount > 1
        ? `${callCount} calls · ${formatDurationMs(entry.totalDurationMs ?? 0)} total`
        : formatTimestamp(entry.startedAt);

    return (
      <div
        key={entry.id}
        title={tooltip}
        className="animate-rise-in flex items-center justify-center gap-1.5 py-6 text-[12.5px] text-[var(--muted)] select-none"
      >
        {isLive ? (
          <StatusDot tone="connected" />
        ) : (
          <IconCall size={13} aria-hidden="true" className="shrink-0 opacity-75" />
        )}
        <span>
          {isLive
            ? 'In a call'
            : callCount > 1
              ? `${callCount} calls`
              : `Called for ${formatCallDuration(entry.startedAt, entry.endedAt)}`}
        </span>
      </div>
    );
  };

  const renderUserBubble = (entry: UserChatEntry, isRun: boolean, afterCall: boolean) => (
    <div
      key={entry.id}
      className={`animate-rise-in flex flex-col items-end ${afterCall ? 'mt-0' : isRun ? 'mt-1' : 'mt-5'}`}
    >
      {entry.attachments && entry.attachments.length > 0 ? (
        <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
          {entry.attachments.map((att) => (
            <img
              key={att.id}
              src={`data:${att.mimeType};base64,${att.dataBase64}`}
              alt={att.name}
              className="max-h-[180px] max-w-[260px] rounded-[16px] object-cover"
            />
          ))}
        </div>
      ) : null}

      {entry.text ? (
        <div
          data-selectable
          title={formatTimestamp(entry.at)}
          className="max-w-[86%] whitespace-pre-wrap break-words rounded-[20px] bg-[var(--user-bubble)] px-4 py-2 text-[14px] leading-[1.4286] text-[var(--user-bubble-fg)] sm:max-w-[80%]"
        >
          {entry.text}
        </div>
      ) : null}
    </div>
  );

  const handleDismissProactive = useCallback(async (alertId: string) => {
    setChatState((prev) => ({
      ...prev,
      entries: prev.entries.map((e) =>
        e.id === alertId && e.kind === 'assistant'
          ? { ...e, meta: { ...(e.meta ?? {}), dismissed: true } }
          : e,
      ),
    }));
    await api(`/v1/proactive/alerts/${encodeURIComponent(alertId)}/feedback`, {
      method: 'POST',
      body: JSON.stringify({ status: 'dismissed' }),
    }).catch(() => undefined);
  }, []);

  const renderAssistantBubble = (
    entry: AssistantChatEntry,
    isRun: boolean,
    showAvatar: boolean,
    afterCall: boolean,
  ) => {
    const isProactive = entry.source === 'proactive';
    const isUrgent = isProactive && entry.meta?.urgency === 'critical';
    const isDismissed = isProactive && entry.meta?.dismissed === true;
    const alertId = entry.meta?.alertId ?? entry.id;
    return (
    <div
      key={entry.id}
      className={`animate-rise-in flex items-end gap-2 ${isProactive ? 'mt-4' : afterCall ? 'mt-0' : isRun ? 'mt-1' : 'mt-5'} ${isDismissed ? 'opacity-55' : ''}`}
    >
      <div className="flex h-7 w-7 shrink-0 items-center justify-center">
        {showAvatar ? <MiniOrb size="xs" live={entry.streaming} /> : null}
      </div>

      <div className="flex min-w-0 max-w-[86%] flex-col items-start gap-1 sm:max-w-[80%]">
        {isProactive ? (
          <div className="flex items-center gap-2 px-1 text-[11px] leading-none text-[var(--muted)]">
            <span className={isUrgent ? 'text-[var(--err)]' : ''}>
              {isUrgent ? 'Urgent heads up' : 'Heads up'}
            </span>
            {!isDismissed ? (
              <button
                type="button"
                onClick={() => void handleDismissProactive(alertId)}
                className="cursor-pointer border-0 bg-transparent p-0 text-[11px] text-[var(--muted)] transition-colors hover:text-[var(--text)]"
              >
                Dismiss
              </button>
            ) : (
              <span>Dismissed</span>
            )}
          </div>
        ) : null}
        <div
          data-selectable
          title={formatTimestamp(entry.at)}
          className={`w-fit max-w-full break-words rounded-[20px] px-4 py-2 text-[14px] leading-[1.4286] ${
            entry.error
              ? 'bg-[var(--error-bubble-bg)] text-[var(--err)]'
              : 'bg-[var(--dork-bubble)] text-[var(--dork-bubble-fg)]'
          }`}
        >
          {entry.error ? (
            entry.error
          ) : entry.streaming && !entry.text ? (
            <div className="inline-flex items-center gap-1 py-1" aria-label="Thinking">
              <span className="eevee-typing-dot h-1.5 w-1.5 rounded-full bg-[var(--muted)]" />
              <span className="eevee-typing-dot h-1.5 w-1.5 rounded-full bg-[var(--muted)] [animation-delay:160ms]" />
              <span className="eevee-typing-dot h-1.5 w-1.5 rounded-full bg-[var(--muted)] [animation-delay:320ms]" />
            </div>
          ) : (
            <div
              className="eevee-md"
              onClick={(event) => {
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
              }}
              dangerouslySetInnerHTML={{ __html: renderChatText(entry.text) }}
            />
          )}
        </div>
      </div>
    </div>
    );
  };

  const isSettingsView = !selectedTask && activeSection !== 'chat' && activeSection !== 'tasks';
  const showTopRail = isDesktop ? !sidebarOpen : isMobileWeb;
  const activeTaskCount = useMemo(() => tasks.filter((t) => isTaskActive(t.status)).length, [tasks]);
  const activeFilteredTasks = useMemo(() => filteredTasks.filter((t) => isTaskActive(t.status)), [filteredTasks]);
  const pastFilteredTasks = useMemo(() => filteredTasks.filter((t) => !isTaskActive(t.status)), [filteredTasks]);
  const chatInputCards = useMemo(() => {
    const cutoff = Date.now() - 2 * 60 * 60_000;
    return inputRequests
      .filter((r) => r.status === 'pending' || (r.decidedAt ?? r.createdAt) >= cutoff)
      .slice(0, 6)
      .reverse();
  }, [inputRequests]);
  const chatPausedTasks = useMemo(() => {
    const pendingInputIds = new Set(
      inputRequests.filter((r) => r.status === 'pending').map((r) => r.id),
    );
    return tasks.filter(
      (t) =>
        t.status === 'paused' &&
        (!t.pauseInputRequestId || !pendingInputIds.has(t.pauseInputRequestId)),
    );
  }, [tasks, inputRequests]);

  return (
    <div
      className={`eevee-shell-root flex h-dvh w-full overflow-hidden bg-[var(--shell-bg)] ${
        isDesktop
          ? 'p-1'
          : isMobileWeb
            ? 'pt-[max(0.25rem,env(safe-area-inset-top))]'
            : 'pt-[max(0.25rem,env(safe-area-inset-top))] pr-[max(0.25rem,env(safe-area-inset-right))] pb-[max(0.25rem,env(safe-area-inset-bottom))] pl-[max(0.25rem,env(safe-area-inset-left))]'
      } ${showTopRail ? 'flex-col' : ''}`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleWebFileChange}
      />

      {/* Top rail: toggleable centered layout on desktop, always-on left-aligned layout on mobile web (no toggle) */}
      {showTopRail && !isDesktop ? (
        <header className="flex min-h-12 shrink-0 items-center justify-between gap-2 px-2.5 select-none">
          <div className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => selectSection('chat')}
              title="Eevee"
              aria-label="Eevee"
              aria-current={selectedTask === null && activeSection === 'chat' ? 'page' : undefined}
              className={`inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 p-0 transition-colors active:scale-[0.96] ${
                selectedTask === null && activeSection === 'chat'
                  ? 'bg-[var(--sidebar-item-active)]'
                  : 'bg-transparent hover:bg-[var(--sidebar-item-hover)]'
              }`}
            >
              <MiniOrb size="2xs" live={voiceActive && !chatState.voiceMuted} />
            </button>

            <nav className="flex min-w-0 items-center gap-1" aria-label="Primary">
              <button
                type="button"
                onClick={() => selectSection('tasks')}
                title="Tasks"
                aria-label="Tasks"
                aria-current={activeSection === 'tasks' || selectedTask !== null ? 'page' : undefined}
                className={`relative inline-flex h-9 min-w-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border-0 px-2.5 text-[13px] font-normal leading-none whitespace-nowrap transition-colors active:scale-[0.96] sm:h-8 ${
                  activeSection === 'tasks' || selectedTask !== null
                    ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                    : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
                }`}
              >
                <IconChecklist
                  size={16}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors sm:h-3.5 sm:w-3.5 ${
                    activeSection === 'tasks' || selectedTask !== null
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span className="hidden sm:inline">Tasks</span>
                {activeTaskCount > 0 ? (
                  <>
                    <span
                      className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--ok)] sm:hidden"
                      aria-hidden="true"
                    />
                    <span className="hidden sm:inline-flex">
                      <StatusDot tone="connected" />
                    </span>
                  </>
                ) : null}
              </button>

              <button
                type="button"
                onClick={() => selectSection('connections')}
                title="Connections"
                aria-label="Connections"
                aria-current={selectedTask === null && activeSection === 'connections' ? 'page' : undefined}
                className={`relative inline-flex h-9 min-w-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border-0 px-2.5 text-[13px] font-normal leading-none whitespace-nowrap transition-colors active:scale-[0.96] sm:h-8 ${
                  selectedTask === null && activeSection === 'connections'
                    ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                    : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
                }`}
              >
                <IconPuzzle
                  size={16}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors sm:h-3.5 sm:w-3.5 ${
                    selectedTask === null && activeSection === 'connections'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span className="hidden sm:inline">Connections</span>
                {mcpAuthRequired.length > 0 ? (
                  <span
                    className="absolute top-1.5 right-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)] sm:static"
                    title={`${mcpAuthRequired.map((c) => c.name).join(', ')} need${mcpAuthRequired.length === 1 ? 's' : ''} sign-in`}
                  />
                ) : null}
              </button>

              <button
                type="button"
                onClick={() => selectSection('vault')}
                title="Vault"
                aria-label="Vault"
                aria-current={selectedTask === null && activeSection === 'vault' ? 'page' : undefined}
                className={`inline-flex h-9 min-w-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border-0 px-2.5 text-[13px] font-normal leading-none whitespace-nowrap transition-colors active:scale-[0.96] sm:h-8 ${
                  selectedTask === null && activeSection === 'vault'
                    ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                    : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
                }`}
              >
                <IconKeyhole2
                  size={16}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors sm:h-3.5 sm:w-3.5 ${
                    selectedTask === null && activeSection === 'vault'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span className="hidden sm:inline">Vault</span>
              </button>

              <button
                type="button"
                onClick={() => selectSection('memory')}
                title="Memory"
                aria-label="Memory"
                aria-current={selectedTask === null && activeSection === 'memory' ? 'page' : undefined}
                className={`inline-flex h-9 min-w-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border-0 px-2.5 text-[13px] font-normal leading-none whitespace-nowrap transition-colors active:scale-[0.96] sm:h-8 ${
                  selectedTask === null && activeSection === 'memory'
                    ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                    : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
                }`}
              >
                <IconBrain
                  size={16}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors sm:h-3.5 sm:w-3.5 ${
                    selectedTask === null && activeSection === 'memory'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span className="hidden sm:inline">Memory</span>
              </button>
            </nav>
          </div>

          <button
            type="button"
            onClick={() => selectSection('general')}
            title={activeUser ? `${activeUser.name || activeUser.email} · Settings` : 'Settings'}
            aria-label={activeUser ? `${activeUser.name || activeUser.email} settings` : 'Account and settings'}
            aria-current={selectedTask === null && activeSection === 'general' ? 'page' : undefined}
            className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 transition-colors active:scale-[0.96]"
          >
            <span
              className={`inline-flex h-6 w-6 items-center justify-center overflow-hidden rounded-full transition-colors ${
                selectedTask === null && activeSection === 'general'
                  ? 'ring-1 ring-[var(--composer-border-focus)]'
                  : 'hover:opacity-90'
              }`}
            >
              <UserAvatar
                src={activeUser?.image}
                name={activeUser?.name}
                email={activeUser?.email}
                size="xs"
              />
            </span>
          </button>
        </header>
      ) : null}

      {showTopRail && isDesktop ? (
        <header className="app-drag mb-1 grid h-8 shrink-0 grid-cols-[1fr_auto_1fr] items-center select-none">
          <div className={`flex items-center justify-self-start ${isMacDesktop ? 'pl-[75.5px]' : 'pl-1.5'}`}>
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              title="Expand sidebar"
              aria-label="Expand sidebar"
              className="app-no-drag inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]"
            >
              <IconChevronDownMedium size={15} aria-hidden="true" />
            </button>
          </div>

          <nav
            className="app-no-drag grid grid-cols-[1fr_auto_1fr] items-center gap-1 justify-self-center"
            aria-label="Primary"
          >
            <div className="flex items-center justify-end gap-1">
              <button
                type="button"
                onClick={() => selectSection('tasks')}
                title="Tasks"
                aria-label="Tasks"
                aria-current={activeSection === 'tasks' || selectedTask !== null ? 'page' : undefined}
                className={`relative inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-full border-0 px-2.5 text-[13px] font-normal leading-none whitespace-nowrap transition-colors active:scale-[0.96] ${
                  activeSection === 'tasks' || selectedTask !== null
                    ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                    : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
                }`}
              >
                <IconChecklist
                  size={14}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    activeSection === 'tasks' || selectedTask !== null
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span>Tasks</span>
                {activeTaskCount > 0 ? <StatusDot tone="connected" /> : null}
              </button>

              <button
                type="button"
                onClick={() => selectSection('connections')}
                title="Connections"
                aria-label="Connections"
                aria-current={selectedTask === null && activeSection === 'connections' ? 'page' : undefined}
                className={`relative inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-full border-0 px-2.5 text-[13px] font-normal leading-none whitespace-nowrap transition-colors active:scale-[0.96] ${
                  selectedTask === null && activeSection === 'connections'
                    ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                    : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
                }`}
              >
                <IconPuzzle
                  size={14}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    selectedTask === null && activeSection === 'connections'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span>Connections</span>
                {mcpAuthRequired.length > 0 ? (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)]"
                    title={`${mcpAuthRequired.map((c) => c.name).join(', ')} need${mcpAuthRequired.length === 1 ? 's' : ''} sign-in`}
                  />
                ) : null}
              </button>
            </div>

            <button
              type="button"
              onClick={() => selectSection('chat')}
              title="Eevee"
              aria-label="Eevee"
              aria-current={selectedTask === null && activeSection === 'chat' ? 'page' : undefined}
              className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-0 p-0 transition-colors active:scale-[0.96] ${
                selectedTask === null && activeSection === 'chat'
                  ? 'bg-[var(--sidebar-item-active)]'
                  : 'bg-transparent hover:bg-[var(--sidebar-item-hover)]'
              }`}
            >
              <MiniOrb size="2xs" live={voiceActive && !chatState.voiceMuted} />
            </button>

            <div className="flex items-center justify-start gap-1">
              <button
                type="button"
                onClick={() => selectSection('vault')}
                title="Vault"
                aria-label="Vault"
                aria-current={selectedTask === null && activeSection === 'vault' ? 'page' : undefined}
                className={`inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-full border-0 px-2.5 text-[13px] font-normal leading-none whitespace-nowrap transition-colors active:scale-[0.96] ${
                  selectedTask === null && activeSection === 'vault'
                    ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                    : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
                }`}
              >
                <IconKeyhole2
                  size={14}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    selectedTask === null && activeSection === 'vault'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span>Vault</span>
              </button>

              <button
                type="button"
                onClick={() => selectSection('memory')}
                title="Memory"
                aria-label="Memory"
                aria-current={selectedTask === null && activeSection === 'memory' ? 'page' : undefined}
                className={`inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-full border-0 px-2.5 text-[13px] font-normal leading-none whitespace-nowrap transition-colors active:scale-[0.96] ${
                  selectedTask === null && activeSection === 'memory'
                    ? 'bg-[var(--sidebar-item-active)] text-[var(--ink)]'
                    : 'bg-transparent text-[var(--muted)] hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]'
                }`}
              >
                <IconBrain
                  size={14}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    selectedTask === null && activeSection === 'memory'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span>Memory</span>
              </button>
            </div>
          </nav>

          <div className="flex items-center gap-1.5 justify-self-end pr-1.5">
            {updateStatus && (updateStatus.phase === 'downloading' || updateStatus.phase === 'installing') ? (
              <span
                title={
                  updateStatus.phase === 'downloading' && updateStatus.percent > 0
                    ? `Downloading Eevee v${updateStatus.version} (${updateStatus.percent}%)`
                    : `Updating Eevee to v${updateStatus.version}…`
                }
                aria-label={
                  updateStatus.phase === 'downloading' && updateStatus.percent > 0
                    ? `Downloading update ${updateStatus.percent}%`
                    : 'Updating'
                }
                className="app-no-drag inline-flex h-6 w-6 items-center justify-center rounded-full bg-[var(--sidebar-item-active)] text-[var(--muted)]"
              >
                <IconArrowRotateClockwise size={13} aria-hidden="true" className="animate-spin" />
              </span>
            ) : updateStatus && (updateStatus.phase === 'downloaded' || updateStatus.phase === 'available') ? (
              <button
                type="button"
                onClick={() => void bridge?.installOrOpenUpdate?.()}
                title={
                  updateStatus.phase === 'downloaded'
                    ? `Restart to update to v${updateStatus.version}`
                    : `Update to v${updateStatus.version}`
                }
                aria-label={
                  updateStatus.phase === 'downloaded'
                    ? `Restart to update to v${updateStatus.version}`
                    : `Update to v${updateStatus.version}`
                }
                className="app-no-drag inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-0 bg-[#007AFF] text-white transition-colors hover:bg-[#0066E5] active:scale-[0.97]"
              >
                <IconArrowDown size={13} aria-hidden="true" />
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => selectSection('general')}
              title={activeUser ? `${activeUser.name || activeUser.email} · Settings` : 'Settings'}
              aria-label={activeUser ? `${activeUser.name || activeUser.email} settings` : 'Account and settings'}
              aria-current={selectedTask === null && activeSection === 'general' ? 'page' : undefined}
              className={`app-no-drag inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-0 p-0 overflow-hidden transition-colors active:scale-[0.96] ${
                selectedTask === null && activeSection === 'general'
                  ? 'ring-1 ring-[var(--composer-border-focus)]'
                  : 'hover:opacity-90'
              }`}
            >
              <UserAvatar
                src={activeUser?.image}
                name={activeUser?.name}
                email={activeUser?.email}
                size="xs"
              />
            </button>
          </div>
        </header>
      ) : null}

      {/* Left greyish sidebar */}
      {!showTopRail ? (
        <aside className="flex w-[264px] shrink-0 flex-col bg-[var(--shell-bg)] select-none">
          {/* Desktop top strip: draggable for macOS traffic lights + collapse button. Web: clean top padding, no collapse button. */}
          {isDesktop ? (
            <div className="app-drag mb-1.5 flex h-8 shrink-0 items-center justify-end pr-1.5 pt-[1px]">
              <button
                type="button"
                onClick={() => setSidebarOpen(false)}
                title="Switch to top rail"
                aria-label="Switch to top rail"
                className="app-no-drag inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]"
              >
                <IconChevronTopMedium size={15} aria-hidden="true" />
              </button>
            </div>
          ) : (
            <div className="h-2.5 shrink-0" />
          )}

          <div className="flex min-h-0 flex-1 flex-col gap-3 px-1 pb-2">
            {/* Primary nav link rows */}
            <nav className="flex flex-col gap-[3px]" aria-label="Primary">
              <button
                type="button"
                onClick={() => selectSection('chat')}
                className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 px-2 text-left text-[14px] font-normal text-[var(--ink)] transition-colors ${
                  selectedTask === null && activeSection === 'chat'
                    ? 'bg-[var(--sidebar-item-active)]'
                    : 'bg-transparent hover:bg-[var(--sidebar-item-hover)]'
                }`}
              >
                <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                  <MiniOrb size="2xs" live={voiceActive && !chatState.voiceMuted} />
                </span>
                <span className="truncate">Eevee</span>
              </button>

              <button
                type="button"
                onClick={() => selectSection('connections')}
                className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 px-2 text-left text-[14px] font-normal text-[var(--ink)] transition-colors ${
                  selectedTask === null && activeSection === 'connections'
                    ? 'bg-[var(--sidebar-item-active)]'
                    : 'bg-transparent hover:bg-[var(--sidebar-item-hover)]'
                }`}
              >
                <IconPuzzle
                  size={16}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    selectedTask === null && activeSection === 'connections'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span className="truncate">Connections</span>
                {mcpAuthRequired.length > 0 ? (
                  <span
                    className="ml-auto h-2 w-2 shrink-0 rounded-full bg-[var(--warn)]"
                    title={`${mcpAuthRequired.map((c) => c.name).join(', ')} need${mcpAuthRequired.length === 1 ? 's' : ''} sign-in`}
                  />
                ) : null}
              </button>

              <button
                type="button"
                onClick={() => selectSection('vault')}
                className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 px-2 text-left text-[14px] font-normal text-[var(--ink)] transition-colors ${
                  selectedTask === null && activeSection === 'vault'
                    ? 'bg-[var(--sidebar-item-active)]'
                    : 'bg-transparent hover:bg-[var(--sidebar-item-hover)]'
                }`}
              >
                <IconKeyhole2
                  size={16}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    selectedTask === null && activeSection === 'vault'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span className="truncate">Vault</span>
              </button>

              <button
                type="button"
                onClick={() => selectSection('memory')}
                className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 px-2 text-left text-[14px] font-normal text-[var(--ink)] transition-colors ${
                  selectedTask === null && activeSection === 'memory'
                    ? 'bg-[var(--sidebar-item-active)]'
                    : 'bg-transparent hover:bg-[var(--sidebar-item-hover)]'
                }`}
              >
                <IconBrain
                  size={16}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    selectedTask === null && activeSection === 'memory'
                      ? 'text-[var(--sidebar-nav-icon-active)]'
                      : 'text-[var(--sidebar-nav-icon)]'
                  }`}
                />
                <span className="truncate">Memory</span>
              </button>
            </nav>

            {/* Search + Tasks list (nothing rendered below Search when empty) */}
            <div className="flex min-h-0 flex-1 flex-col gap-1">
              <label className="flex h-8 shrink-0 cursor-text items-center gap-2 px-2 text-[14px] text-[var(--sidebar-search)]">
                <IconMagnifyingGlass2 size={15} aria-hidden="true" className="shrink-0" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search"
                  aria-label="Search tasks"
                  className="w-full cursor-text border-0 bg-transparent p-0 text-[14px] text-[var(--ink)] placeholder:text-[var(--sidebar-search)] outline-none"
                />
              </label>

              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                {filteredTasks.length === 0 ? (
                  searchQuery.trim() ? (
                    <div className="px-3 py-2.5 text-[12.5px] text-[var(--muted)] opacity-75">
                      No matching tasks
                    </div>
                  ) : null
                ) : (
                  filteredTasks.map((task) => {
                    const active = isTaskActive(task.status);
                    const selected = selectedTask?.id === task.id;
                    const displayTitle = deriveTaskTitle(task.description, task.title);
                    const stepTotal = task.steps?.length ?? 0;
                    const stepDone = task.steps?.filter((s) => s.status === 'completed').length ?? 0;
                    return (
                      <button
                        key={task.id}
                        type="button"
                        onClick={() => setSelectedTaskId(task.id)}
                        className={`flex w-full cursor-pointer flex-col gap-[3px] rounded-[10px] border-0 px-3 py-2.5 text-left transition-colors ${
                          selected
                            ? 'bg-[var(--sidebar-item-active)]'
                            : 'bg-transparent hover:bg-[var(--sidebar-item-hover)]'
                        }`}
                      >
                        <div className="flex items-center gap-[7px]">
                          {task.status === 'paused' ? (
                            <StatusDot tone="signing_in" />
                          ) : active ? (
                            <StatusDot tone="connected" />
                          ) : task.status === 'failed' ? (
                            <StatusDot tone="error" />
                          ) : null}
                          <span className="truncate text-[13.5px] font-medium text-[var(--ink)]">
                            {displayTitle}
                          </span>
                        </div>
                        <span className="text-[12.5px] text-[var(--muted)]">
                          {active
                            ? `${taskStatusLabel(task.status)}${stepTotal > 0 ? ` · ${stepDone}/${stepTotal}` : ''} · ${formatSidebarDate(task.createdAt)}`
                            : stepTotal > 0
                              ? `${stepDone}/${stepTotal} steps · ${formatSidebarDate(task.finishedAt ?? task.updatedAt)}`
                              : formatSidebarDate(task.finishedAt ?? task.updatedAt)}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Bottom sidebar footer: user avatar left, desktop update pill right */}
            <div className="flex shrink-0 items-center justify-between gap-2 px-2 pt-1">
              <button
                type="button"
                onClick={() => selectSection('general')}
                title={activeUser ? `${activeUser.name || activeUser.email} · Settings` : 'Settings'}
                aria-label={activeUser ? `${activeUser.name || activeUser.email} settings` : 'Account and settings'}
                className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-0 p-0 overflow-hidden transition-colors ${
                  selectedTask === null && activeSection === 'general'
                    ? 'ring-1 ring-[var(--composer-border-focus)]'
                    : 'hover:opacity-90'
                }`}
              >
                <UserAvatar
                  src={activeUser?.image}
                  name={activeUser?.name}
                  email={activeUser?.email}
                  size="xs"
                />
              </button>

              {isDesktop && updateStatus && (updateStatus.phase === 'downloading' || updateStatus.phase === 'installing') ? (
                <span
                  title={`Downloading Eevee v${updateStatus.version}`}
                  className="inline-flex h-6 items-center rounded-full border-0 bg-[var(--sidebar-item-active)] px-2.5 text-[11.5px] font-medium text-[var(--muted)] tabular-nums"
                >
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
                  className="inline-flex h-6 cursor-pointer items-center rounded-full border-0 bg-[#007AFF] px-2.5 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0066E5] active:scale-[0.97]"
                >
                  Update
                </button>
              ) : null}
            </div>
          </div>
        </aside>
      ) : null}

      {/* Right (or bottom in top rail mode) inset rounded content canvas */}
      <main className={`flex min-h-0 min-w-0 flex-1 ${!showTopRail ? 'pl-1' : ''}`}>
        <div
          className={`relative flex h-full w-full flex-col overflow-hidden bg-[var(--canvas-bg)] ${
            isMobileWeb
              ? 'rounded-t-[16px] rounded-b-none border-x-0 border-b-0 border-t border-[var(--canvas-border)]'
              : 'rounded-[12px] border border-[var(--canvas-border)]'
          }`}
        >
          {/* Overlaid top chrome: never crops the scroll area */}
          {voiceActive && bridge ? (
            <header className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-8 items-center justify-end pr-4 pt-[1px]">
              <div className="pointer-events-auto app-no-drag flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => bridge.toggleMute()}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-[var(--dork-bubble)] px-3 text-[12px] font-medium text-[var(--text)] transition-opacity hover:opacity-85"
                >
                  <StatusDot tone={chatState.voiceMuted ? 'signing_in' : 'connected'} />
                  <span>{chatState.voiceMuted ? 'Muted' : 'Listening'}</span>
                </button>
              </div>
            </header>
          ) : null}

          {/* Task detail view */}
          {selectedTask ? (
            <TaskDetailView
              task={selectedTask}
              taskInputs={inputRequests}
              onBack={
                showTopRail || activeSection === 'tasks'
                  ? () => {
                      setSelectedTaskId(null);
                      setActiveSection('tasks');
                    }
                  : undefined
              }
              onPause={(t) => void handlePauseTask(t as TaskChatEntry)}
              onResume={(t, msg) => void handleResumeTask(t as TaskChatEntry, msg)}
              onInputResolved={handleInputResolved}
              onCancel={() => void handleCancelTask(selectedTask)}
              onOpenExternal={(url) => {
                if (bridge?.openExternal) void bridge.openExternal(url);
                else window.open(url, '_blank', 'noopener,noreferrer');
              }}
            />
          ) : null}

          {/* Tasks list page (accessible from top rail) */}
          {!selectedTask && activeSection === 'tasks' ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 pt-6 pb-8 sm:px-6 sm:pt-10 sm:pb-12">
              <div className="mx-auto flex w-full max-w-[520px] flex-col gap-5">
                <label className="flex h-9 w-full cursor-text items-center gap-2 rounded-[10px] bg-[var(--input-bg)] px-3 text-[13.5px] text-[var(--muted)]">
                  <IconMagnifyingGlass2 size={15} aria-hidden="true" className="shrink-0" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search tasks"
                    aria-label="Search tasks"
                    className="w-full cursor-text border-0 bg-transparent p-0 text-[13.5px] text-[var(--ink)] placeholder:text-[var(--muted)] outline-none"
                  />
                </label>

                {filteredTasks.length === 0 ? (
                  <SettingsSection title="Tasks">
                    <SettingsCard>
                      <div className="px-4 py-8 text-center">
                        <div className="text-[13.5px] font-medium text-[var(--ink)]">
                          {searchQuery.trim() ? 'No matching tasks' : 'No tasks yet'}
                        </div>
                        <div className="mt-1 text-[12.5px] text-[var(--muted)]">
                          {searchQuery.trim()
                            ? 'Try a different search term.'
                            : 'Ask Eevee to run a background task on your Mac or in the cloud.'}
                        </div>
                      </div>
                    </SettingsCard>
                  </SettingsSection>
                ) : (
                  <>
                    {activeFilteredTasks.length > 0 ? (
                      <SettingsSection title="Active">
                        <SettingsCard>
                          {activeFilteredTasks.map((task, idx) => (
                            <div key={task.id}>
                              {idx > 0 ? <RowDivider /> : null}
                              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-[var(--row-hover)]">
                                <button
                                  type="button"
                                  onClick={() => setSelectedTaskId(task.id)}
                                  className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 border-0 bg-transparent p-0 text-left"
                                >
                                  <div className="flex items-center gap-2">
                                    <StatusDot tone={task.status === 'paused' ? 'signing_in' : 'connected'} />
                                    <span className="truncate text-[13.5px] font-medium text-[var(--ink)]">
                                      {deriveTaskTitle(task.description, task.title)}
                                    </span>
                                  </div>
                                  <span className="text-[12px] text-[var(--muted)]">
                                    {taskStatusLabel(task.status)}
                                    {task.status === 'paused' && task.pauseMessage ? ` · ${task.pauseMessage}` : ''} ·{' '}
                                    {formatSidebarDate(task.createdAt)} ·{' '}
                                    {task.target === 'computer' ? 'This Mac' : 'Cloud'}
                                  </span>
                                </button>
                                {task.status === 'paused' ? (
                                  <Button variant="primary" onClick={() => void handleResumeTask(task)}>
                                    Continue
                                  </Button>
                                ) : null}
                                <Button onClick={() => void handleCancelTask(task)}>Cancel</Button>
                              </div>
                            </div>
                          ))}
                        </SettingsCard>
                      </SettingsSection>
                    ) : null}

                    {pastFilteredTasks.length > 0 ? (
                      <SettingsSection title={activeFilteredTasks.length > 0 ? 'History' : 'Tasks'}>
                        <SettingsCard>
                          {pastFilteredTasks.map((task, idx) => (
                            <div key={task.id}>
                              {idx > 0 ? <RowDivider /> : null}
                              <button
                                type="button"
                                onClick={() => setSelectedTaskId(task.id)}
                                className="flex w-full cursor-pointer items-center justify-between gap-3 border-0 bg-transparent px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--row-hover)]"
                              >
                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                  <div className="flex items-center gap-2">
                                    {task.status === 'failed' ? <StatusDot tone="error" /> : null}
                                    <span className="truncate text-[13.5px] font-medium text-[var(--ink)]">
                                      {task.description}
                                    </span>
                                  </div>
                                  <span className="text-[12px] text-[var(--muted)]">
                                    {taskStatusLabel(task.status)} · {formatSidebarDate(task.finishedAt ?? task.updatedAt)} ·{' '}
                                    {task.target === 'computer' ? 'This Mac' : 'Cloud'}
                                  </span>
                                </div>
                              </button>
                            </div>
                          ))}
                        </SettingsCard>
                      </SettingsSection>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          ) : null}

          {/* Embedded Settings sections (Connections / Vault / Memory / General) */}
          {settingsMounted && activeUser ? (
            <div className={isSettingsView ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
              <SettingsPage
                user={activeUser}
                embeddedSection={
                  activeSection === 'chat' || activeSection === 'tasks' ? 'general' : activeSection
                }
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
            </div>
          ) : isSettingsView && !activeUser ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <MiniOrb size="sm" />
              <div className="text-[14px] font-medium text-[var(--ink)]">Sign in to Eevee</div>
              <div className="max-w-[300px] text-[12.5px] text-[var(--muted)]">
                Sign in to manage Connections, Vault, Memory, and synced devices.
              </div>
              {bridge?.signInCloud ? (
                <Button
                  variant="primary"
                  disabled={signingInCloud}
                  onClick={() => {
                    setSigningInCloud(true);
                    void bridge.signInCloud?.().finally(() => setSigningInCloud(false));
                  }}
                >
                  {signingInCloud ? 'Signing in…' : 'Sign in'}
                </Button>
              ) : null}
            </div>
          ) : null}

          {/* Chat view */}
          {!selectedTask && activeSection === 'chat' ? (
            <div className="relative flex min-h-0 flex-1 flex-col">
              <div className="chat-top-fade" aria-hidden="true">
                <div className="chat-top-fade-layer" data-step="1" />
                <div className="chat-top-fade-layer" data-step="2" />
                <div className="chat-top-fade-layer" data-step="3" />
                <div className="chat-top-fade-layer" data-step="4" />
              </div>

              <div
                ref={viewportRef}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  setStickToBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 64);
                }}
                className="flex min-h-0 flex-1 flex-col overflow-y-auto"
              >
                <div
                  ref={threadContentRef}
                  style={{ paddingBottom: composerHeight + 16 }}
                  className="mx-auto flex min-h-full w-full max-w-[680px] shrink-0 flex-col px-3.5 pt-8 sm:px-6 sm:pt-10"
                >
                  {conversation.length === 0 &&
                  pendingConfirmations.length === 0 &&
                  chatInputCards.length === 0 &&
                  chatPausedTasks.length === 0 ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-center">
                      <MiniOrb size="sm" />
                      <div className="text-[14px] font-medium text-[var(--ink)] opacity-75">
                        Ask Eevee anything
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col">
                      {conversation.map((entry, idx) => {
                        if (entry.kind === 'call') {
                          return renderCallBubble(entry);
                        }
                        const prev = idx > 0 ? conversation[idx - 1] : undefined;
                        const next = idx + 1 < conversation.length ? conversation[idx + 1] : undefined;
                        const prevAt = prev && prev.kind !== 'call' ? prev.at : 0;
                        const nextAt = next && next.kind !== 'call' ? next.at : 0;
                        const isRun = prev?.kind === entry.kind && entry.at - prevAt <= TIME_RUN_GAP_MS;
                        const isLastInRun =
                          !next || next.kind !== entry.kind || nextAt - entry.at > TIME_RUN_GAP_MS;

                        const afterCall = prev?.kind === 'call';

                        return entry.kind === 'user'
                          ? renderUserBubble(entry, isRun, afterCall)
                          : renderAssistantBubble(entry, isRun, isLastInRun, afterCall);
                      })}

                      {chatInputCards.length > 0 ? (
                        <div className="mt-3 flex flex-col gap-1">
                          {chatInputCards.map((req) => (
                            <InputRequestCard
                              key={req.id}
                              request={req}
                              onResolved={handleInputResolved}
                              onOpenExternal={(url) => {
                                if (bridge?.openExternal) void bridge.openExternal(url);
                                else window.open(url, '_blank', 'noopener,noreferrer');
                              }}
                            />
                          ))}
                        </div>
                      ) : null}

                      {chatPausedTasks.length > 0 ? (
                        <div className="mt-2 flex flex-col gap-1">
                          {chatPausedTasks.map((task) => (
                            <PausedTaskCard
                              key={task.id}
                              taskId={task.taskId}
                              title={task.title}
                              description={task.description}
                              pauseKind={task.pauseKind}
                              pauseMessage={task.pauseMessage}
                              onResume={(msg) => handleResumeTask(task, msg)}
                              onCancel={() => handleCancelTask(task)}
                              onOpenTask={() => setSelectedTaskId(task.id)}
                            />
                          ))}
                        </div>
                      ) : null}

                      {pendingConfirmations.length > 0 ? (
                        <div className="mt-3 flex flex-col gap-2">
                          {pendingConfirmations.map((req) => (
                            <div key={req.id} className="rounded-[16px] bg-[var(--dork-bubble)] p-3.5">
                              <div className="text-[13.5px] font-medium text-[var(--ink)]">{req.summary}</div>
                              {req.details ? (
                                <div className="mt-1 whitespace-pre-wrap text-[12.5px] text-[var(--muted)]">
                                  {req.details}
                                </div>
                              ) : null}
                              <div className="mt-2.5 flex justify-end gap-2">
                                <Button
                                  onClick={() => {
                                    setPendingConfirmations((prev) => prev.filter((x) => x.id !== req.id));
                                    void bridge?.decide(req.id, 'denied');
                                  }}
                                >
                                  Deny
                                </Button>
                                <Button
                                  variant="primary"
                                  onClick={() => {
                                    setPendingConfirmations((prev) => prev.filter((x) => x.id !== req.id));
                                    void bridge?.decide(req.id, 'approved');
                                  }}
                                >
                                  Approve
                                </Button>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>

              <div
                ref={composerWrapRef}
                style={{
                  background:
                    'linear-gradient(to top, var(--canvas-bg) 0%, var(--canvas-bg) calc(100% - 14px), transparent 100%)',
                }}
                className="pointer-events-none absolute inset-x-0 bottom-0 z-10 pt-3.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-5"
              >
                <div className="pointer-events-auto mx-auto w-full max-w-[680px] px-3 sm:px-6">
                  <ComposerCard
                    inputRef={inputRef}
                    value={draft}
                    onChange={setDraft}
                    attachments={attachments}
                    onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
                    onPickImages={() => void handlePickImages()}
                    onPasteImage={(att) => setAttachments((prev) => [...prev, att].slice(0, 6))}
                    onSubmit={() => void handleSubmit()}
                    onStop={handleStopStream}
                    onFallbackVoice={bridge ? () => bridge.toggleTalk() : undefined}
                    isStreaming={chatState.streamingEntryId !== null}
                    autoFocus={!isMobileWeb}
                  />
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
}
