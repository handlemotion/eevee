import { IconBrain } from '@central-icons-react/round-filled-radius-2-stroke-2/IconBrain';
import { IconKeyhole2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconKeyhole2';
import { IconPuzzle } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPuzzle';
import { IconMagnifyingGlass2 } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconMagnifyingGlass2';
import { IconSidebarSimpleLeftSquare } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconSidebarSimpleLeftSquare';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConfirmationRequest } from '@eevee/shared';
import { Button, StatusDot } from '../../../../server/src/client/components/SettingsKit';
import type {
  AssistantChatEntry,
  ChatAttachment,
  ChatStateSnapshot,
  TaskChatEntry,
  TaskStatus,
  UserChatEntry,
} from '../../chat/types';
import { renderChatMarkdown } from '../chat-markdown';
import { ComposerCard } from './ComposerCard';
import { MiniOrb } from './MiniOrb';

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

function isTaskActive(status: TaskStatus): boolean {
  return status === 'queued' || status === 'provisioning' || status === 'running';
}

function taskStatusLabel(status: TaskStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'provisioning':
      return 'Starting';
    case 'running':
      return 'Running';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

function getUserLetter(user: { name: string; email: string } | null): string {
  const source = user?.name?.trim() || user?.email?.trim() || 'E';
  return source[0]!.toUpperCase();
}

function createPreviewState(): ChatStateSnapshot {
  const now = Date.now();
  return {
    entries: [
      { id: 'u1', kind: 'user', text: 'Did my deploy finish?', at: now - 4 * 60_000, source: 'voice', mode: 'chat' },
      {
        id: 'a1',
        kind: 'assistant',
        text: 'Yes — production deploy **#418** succeeded in `42s` with zero warnings.',
        at: now - 3.9 * 60_000,
        source: 'voice',
      },
      { id: 'u2', kind: 'user', text: 'What port is the local bridge on?', at: now - 1.5 * 60_000, source: 'text', mode: 'chat' },
      {
        id: 'a2',
        kind: 'assistant',
        text: 'It binds automatically on `127.0.0.1` and syncs the port to your account.',
        at: now - 1.4 * 60_000,
        source: 'text',
      },
      {
        id: 't1',
        kind: 'task',
        taskId: 'task-1',
        description: 'Sync Intercom MCP credentials',
        target: 'cloud',
        status: 'running',
        output: 'Connecting to workspace and verifying OAuth scopes…',
        createdAt: now - 2 * 60_000,
        updatedAt: now - 10_000,
      },
      {
        id: 't2',
        kind: 'task',
        taskId: 'task-2',
        description: 'Check production deploy logs',
        target: 'cloud',
        status: 'completed',
        output: 'Deploy #418 healthy across all regions.',
        createdAt: now - 50 * 60_000,
        updatedAt: now - 49 * 60_000,
        finishedAt: now - 49 * 60_000,
      },
    ],
    streamingEntryId: null,
    activeTaskIds: ['task-1'],
    voicePhase: 'idle',
    voiceMuted: false,
  };
}

const TIME_RUN_GAP_MS = 20 * 60_000;

/**
 * Clean macOS desktop app shell:
 * - Left greyish sidebar: traffic lights top-left, Chat row on top, Search, and Tasks list underneath.
 * - Right inset rounded canvas: user bubble top-right, flat-fill messages thread, and composer docked at bottom.
 */
export function ChatApp() {
  const bridge = window.granola;
  const [state, setState] = useState<ChatStateSnapshot>(() =>
    bridge
      ? {
          entries: [],
          streamingEntryId: null,
          activeTaskIds: [],
          voicePhase: 'idle',
          voiceMuted: false,
        }
      : createPreviewState(),
  );
  const [user, setUser] = useState<{ name: string; email: string } | null>(null);
  const [pendingConfirmations, setPendingConfirmations] = useState<ConfirmationRequest[]>([]);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [composerHeight, setComposerHeight] = useState(76);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const threadContentRef = useRef<HTMLDivElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const stickToBottomRef = useRef(true);
  stickToBottomRef.current = stickToBottom;

  const conversation = useMemo(
    () =>
      state.entries.filter(
        (entry): entry is UserChatEntry | AssistantChatEntry =>
          entry.kind === 'user' || entry.kind === 'assistant',
      ),
    [state.entries],
  );

  const tasks = useMemo(
    () =>
      state.entries
        .filter((entry): entry is TaskChatEntry => entry.kind === 'task')
        .sort((a, b) => {
          const aActive = isTaskActive(a.status) ? 1 : 0;
          const bActive = isTaskActive(b.status) ? 1 : 0;
          if (aActive !== bActive) return bActive - aActive;
          return b.createdAt - a.createdAt;
        }),
    [state.entries],
  );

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

  const voiceActive = state.voicePhase === 'live' || state.voicePhase === 'connecting';
  const userLetter = useMemo(() => getUserLetter(user), [user]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get('theme');
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.dataset.theme = theme;
    }

    const focusComposer = () => {
      inputRef.current?.focus();
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    };

    const rafId = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    window.addEventListener('focus', focusComposer);

    if (!bridge) {
      cancelAnimationFrame(rafId);
      document.documentElement.classList.add('is-preview');
      return () => {
        window.removeEventListener('focus', focusComposer);
      };
    }

    void bridge.getChatState().then((snap) => setState(snap));
    void bridge.bootstrap().then((boot) => {
      setUser(boot.user ?? null);
    });

    const offChat = bridge.onChatUpdated((next) => setState(next));
    const offFocus = bridge.onComposerFocus(() => {
      setSelectedTaskId(null);
      focusComposer();
    });
    const offDraft = bridge.onChatDraft((d) => {
      setSelectedTaskId(null);
      setDraft(d.text);
      setAttachments([...d.attachments]);
      setTimeout(() => inputRef.current?.focus(), 20);
    });
    const offConfirm = bridge.onConfirmation((req) => {
      setPendingConfirmations((prev) => (prev.some((x) => x.id === req.id) ? prev : [...prev, req]));
    });
    const offAuth = bridge.onApiKeyChanged(() => {
      void bridge.bootstrap().then((boot) => {
        setUser(boot.user ?? null);
      });
    });

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('focus', focusComposer);
      offChat();
      offFocus();
      offDraft();
      offConfirm();
      offAuth();
    };
  }, [bridge]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!selectedTask && stickToBottom && el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [conversation, pendingConfirmations, stickToBottom, selectedTask, composerHeight]);

  useEffect(() => {
    if (selectedTask) return;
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
  }, [selectedTask]);

  const handleSubmit = async () => {
    const text = draft.trim();
    if (!text && attachments.length === 0) return;

    const payload = {
      text,
      mode: 'chat' as const,
      thinking: 'auto' as const,
      attachments: [...attachments],
    };

    setDraft('');
    setAttachments([]);
    setStickToBottom(true);

    if (bridge) {
      await bridge.sendChatPrompt(payload);
    } else {
      const now = Date.now();
      setState((prev) => ({
        ...prev,
        entries: [
          ...prev.entries,
          { id: `u-${now}`, kind: 'user', text, at: now, source: 'text', mode: 'chat' },
          {
            id: `a-${now}`,
            kind: 'assistant',
            text: `Preview reply to **${text}**`,
            at: now + 50,
            source: 'text',
          },
        ],
      }));
    }
  };

  const handlePickImages = async () => {
    if (!bridge) return;
    const picked = await bridge.pickImageAttachments();
    if (picked.length > 0) {
      setAttachments((prev) => [...prev, ...picked].slice(0, 6));
    }
    inputRef.current?.focus();
  };

  const handleSelectChat = useCallback(() => {
    setSelectedTaskId(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const renderUserBubble = (entry: UserChatEntry, isRun: boolean) => (
    <div
      key={entry.id}
      className={`animate-rise-in flex flex-col items-end ${isRun ? 'mt-1' : 'mt-3'}`}
    >
      {entry.attachments && entry.attachments.length > 0 ? (
        <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
          {entry.attachments.map((att) => (
            <img
              key={att.id}
              src={`data:${att.mimeType};base64,${att.dataBase64}`}
              alt={att.name}
              className="max-h-[180px] max-w-[260px] rounded-[12px] object-cover"
            />
          ))}
        </div>
      ) : null}

      {entry.text ? (
        <div
          data-selectable
          title={formatTimestamp(entry.at)}
          className="max-w-[80%] whitespace-pre-wrap break-words rounded-[12px] bg-[var(--user-bubble)] px-3.5 py-2 text-[14px] leading-[1.4286] text-[var(--user-bubble-fg)]"
        >
          {entry.text}
        </div>
      ) : null}
    </div>
  );

  const renderAssistantBubble = (entry: AssistantChatEntry, isRun: boolean, showAvatar: boolean) => (
    <div
      key={entry.id}
      className={`animate-rise-in flex items-end gap-2 ${isRun ? 'mt-1' : 'mt-3'}`}
    >
      <div className="flex h-7 w-7 shrink-0 items-center justify-center">
        {showAvatar ? <MiniOrb size="xs" live={entry.streaming} /> : null}
      </div>

      <div
        data-selectable
        title={formatTimestamp(entry.at)}
        className={`max-w-[80%] break-words rounded-[12px] px-3.5 py-2 text-[14px] leading-[1.4286] ${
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
                void bridge?.openExternal(a.dataset.externalHref);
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
            dangerouslySetInnerHTML={{ __html: renderChatMarkdown(entry.text) }}
          />
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--shell-bg)] p-1">
      {/* Left greyish sidebar */}
      {sidebarOpen ? (
        <aside className="flex w-[264px] shrink-0 flex-col bg-[var(--shell-bg)] select-none">
          {/* Top draggable strip: native traffic lights left, collapse sidebar button aligned right */}
          <div className="app-drag mb-1.5 flex h-8 shrink-0 items-center justify-end pr-1.5 pt-[1px]">
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              title="Collapse sidebar"
              aria-label="Collapse sidebar"
              className="app-no-drag inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--sidebar-item-hover)] hover:text-[var(--ink)]"
            >
              <IconSidebarSimpleLeftSquare size={15} aria-hidden="true" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-3 px-1 pb-2">
            {/* Primary nav link rows */}
            <nav className="flex flex-col gap-[3px]" aria-label="Primary">
              <button
                type="button"
                onClick={handleSelectChat}
                className={`flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 px-2 text-left text-[14px] font-normal text-[var(--ink)] transition-colors ${
                  selectedTask === null
                    ? 'bg-[var(--sidebar-item-active)]'
                    : 'bg-transparent hover:bg-[var(--sidebar-item-hover)]'
                }`}
              >
                <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                  <MiniOrb size="2xs" live={voiceActive && !state.voiceMuted} />
                </span>
                <span className="truncate">Eevee</span>
              </button>

              <button
                type="button"
                onClick={() => bridge?.openSettings()}
                className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2 text-left text-[14px] font-normal text-[var(--ink)] transition-colors hover:bg-[var(--sidebar-item-hover)]"
              >
                <IconPuzzle size={16} aria-hidden="true" className="shrink-0 text-[var(--sidebar-nav-icon)]" />
                <span className="truncate">Connections</span>
              </button>

              <button
                type="button"
                onClick={() => bridge?.openSettings()}
                className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2 text-left text-[14px] font-normal text-[var(--ink)] transition-colors hover:bg-[var(--sidebar-item-hover)]"
              >
                <IconKeyhole2 size={16} aria-hidden="true" className="shrink-0 text-[var(--sidebar-nav-icon)]" />
                <span className="truncate">Vault</span>
              </button>

              <button
                type="button"
                onClick={() => bridge?.openSettings()}
                className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2 text-left text-[14px] font-normal text-[var(--ink)] transition-colors hover:bg-[var(--sidebar-item-hover)]"
              >
                <IconBrain size={16} aria-hidden="true" className="shrink-0 text-[var(--sidebar-nav-icon)]" />
                <span className="truncate">Memory</span>
              </button>
            </nav>

            {/* Search + Tasks list (no dividers) */}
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
                  ) : (
                    <button
                      type="button"
                      onClick={handleSelectChat}
                      className="flex w-full cursor-pointer flex-col gap-[3px] rounded-[10px] border border-dashed border-[var(--composer-border-focus)] bg-transparent px-3 py-2.5 text-left transition-colors hover:bg-[var(--sidebar-item-hover)]"
                    >
                      <span className="truncate text-[13.5px] font-medium text-[var(--muted)]">
                        New task
                      </span>
                      <span className="text-[12.5px] text-[var(--muted)] opacity-75">
                        Ask Eevee to run something
                      </span>
                    </button>
                  )
                ) : (
                  filteredTasks.map((task) => {
                    const active = isTaskActive(task.status);
                    const selected = selectedTask?.id === task.id;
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
                          {active ? (
                            <StatusDot tone="connected" />
                          ) : task.status === 'failed' ? (
                            <StatusDot tone="error" />
                          ) : null}
                          <span className="truncate text-[13.5px] font-medium text-[var(--ink)]">
                            {task.description}
                          </span>
                        </div>
                        <span className="text-[12.5px] text-[var(--muted)]">
                          {active
                            ? `${taskStatusLabel(task.status)} · ${formatSidebarDate(task.createdAt)}`
                            : formatSidebarDate(task.finishedAt ?? task.updatedAt)}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Bottom-left user pfp */}
            <div className="flex shrink-0 items-center px-2 pt-1">
              <button
                type="button"
                onClick={() => bridge?.openSettings()}
                title={user ? `${user.name || user.email} · Settings` : 'Settings'}
                aria-label={user ? `${user.name || user.email} settings` : 'Account and settings'}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--user-avatar-bg)] text-[11px] font-medium text-[var(--ink)] transition-colors hover:bg-[var(--sidebar-item-hover)]"
              >
                <span>{userLetter}</span>
              </button>
            </div>
          </div>
        </aside>
      ) : null}

      {/* Right inset rounded content canvas */}
      <main className={`flex min-w-0 flex-1 ${sidebarOpen ? 'pl-1' : ''}`}>
        <div className="relative flex h-full w-full flex-col overflow-hidden rounded-[12px] border border-[var(--canvas-border)] bg-[var(--canvas-bg)]">
          {/* Overlaid top chrome: never crops the chat scroll area */}
          <header
            className={`pointer-events-none absolute inset-x-0 top-0 z-10 flex h-8 items-center justify-between pr-4 pt-[1px] ${
              sidebarOpen ? 'pl-4' : 'pl-[76px]'
            }`}
          >
            <div className="pointer-events-auto app-no-drag flex items-center">
              {!sidebarOpen ? (
                <button
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  title="Expand sidebar"
                  aria-label="Expand sidebar"
                  className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)]"
                >
                  <IconSidebarSimpleLeftSquare size={15} aria-hidden="true" />
                </button>
              ) : null}
            </div>
            {!sidebarOpen ? <div className="app-drag pointer-events-auto h-full flex-1" /> : null}
            {voiceActive ? (
              <div className="pointer-events-auto app-no-drag flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => bridge?.toggleMute()}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-[var(--dork-bubble)] px-3 text-[12px] font-medium text-[var(--text)] transition-opacity hover:opacity-85"
                >
                  <StatusDot tone={state.voiceMuted ? 'signing_in' : 'connected'} />
                  <span>{state.voiceMuted ? 'Muted' : 'Listening'}</span>
                </button>
              </div>
            ) : null}
          </header>

          {selectedTask ? (
            /* Selected task detail view */
            <div className="mx-auto flex min-h-0 w-full max-w-[680px] flex-1 flex-col overflow-y-auto px-6 pt-10 pb-6">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <h1 className="m-0 text-[20px] leading-snug font-medium text-[var(--ink)]">
                    {selectedTask.description}
                  </h1>
                  <div className="mt-1 flex items-center gap-2 text-[12.5px] text-[var(--muted)]">
                    <span>{taskStatusLabel(selectedTask.status)}</span>
                    <span>·</span>
                    <span>{formatSidebarDate(selectedTask.createdAt)}</span>
                    <span>·</span>
                    <span>{selectedTask.target === 'computer' ? 'This Mac' : 'Cloud'}</span>
                  </div>
                </div>
                {isTaskActive(selectedTask.status) ? (
                  <Button onClick={() => void bridge?.cancelChatTask(selectedTask.id)}>
                    Cancel
                  </Button>
                ) : null}
              </div>

              {selectedTask.error ? (
                <div
                  data-selectable
                  className="mt-5 rounded-[12px] bg-[var(--error-bubble-bg)] px-4 py-3 text-[13.5px] text-[var(--err)]"
                >
                  {selectedTask.error}
                </div>
              ) : null}

              {selectedTask.output ? (
                <div className="mt-5">
                  <div className="mb-2 text-[12px] font-medium text-[var(--muted)]">Output</div>
                  <div
                    data-selectable
                    className="whitespace-pre-wrap break-words rounded-[12px] bg-[var(--dork-bubble)] px-4 py-3 text-[13.5px] leading-[1.5] text-[var(--text)]"
                  >
                    {selectedTask.output}
                  </div>
                </div>
              ) : isTaskActive(selectedTask.status) ? (
                <div className="mt-5 text-[13.5px] text-[var(--muted)]">Working on it…</div>
              ) : null}

              {selectedTask.stderr ? (
                <div className="mt-4">
                  <div className="mb-2 text-[12px] font-medium text-[var(--muted)]">Logs</div>
                  <pre
                    data-selectable
                    className="m-0 overflow-x-auto whitespace-pre-wrap break-words rounded-[12px] bg-[var(--dork-bubble)] px-4 py-3 font-mono text-[12px] leading-[1.5] text-[var(--muted)]"
                  >
                    {selectedTask.stderr}
                  </pre>
                </div>
              ) : null}
            </div>
          ) : (
            /* Full-bleed scroll viewport + floating bottom composer */
            <div className="relative flex min-h-0 flex-1 flex-col">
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
                  className="mx-auto flex min-h-full w-full max-w-[680px] flex-col px-6 pt-5"
                >
                  {conversation.length === 0 && pendingConfirmations.length === 0 ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-center">
                      <MiniOrb size="sm" />
                      <div className="text-[14px] font-medium text-[var(--ink)] opacity-75">
                        Ask Eevee anything
                      </div>
                    </div>
                  ) : (
                    <div className="mt-auto flex flex-col">
                      {conversation.map((entry, idx) => {
                        const prev = idx > 0 ? conversation[idx - 1] : undefined;
                        const next = idx + 1 < conversation.length ? conversation[idx + 1] : undefined;
                        const isRun = prev?.kind === entry.kind && entry.at - prev.at <= TIME_RUN_GAP_MS;
                        const isLastInRun =
                          !next || next.kind !== entry.kind || next.at - entry.at > TIME_RUN_GAP_MS;

                        return entry.kind === 'user'
                          ? renderUserBubble(entry, isRun)
                          : renderAssistantBubble(entry, isRun, isLastInRun);
                      })}

                      {pendingConfirmations.length > 0 ? (
                        <div className="mt-3 flex flex-col gap-2">
                          {pendingConfirmations.map((req) => (
                            <div
                              key={req.id}
                              className="rounded-[16px] bg-[var(--dork-bubble)] p-3.5"
                            >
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
                className="pointer-events-none absolute inset-x-0 bottom-0 z-10 pt-3.5 pb-5"
              >
                <div className="pointer-events-auto mx-auto w-full max-w-[680px] px-6">
                  <ComposerCard
                    inputRef={inputRef}
                    value={draft}
                    onChange={setDraft}
                    attachments={attachments}
                    onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
                    onPickImages={() => void handlePickImages()}
                    onPasteImage={(att) => setAttachments((prev) => [...prev, att].slice(0, 6))}
                    onSubmit={() => void handleSubmit()}
                    onStop={() => void bridge?.stopChatStream()}
                    onFallbackVoice={() => bridge?.toggleTalk()}
                    isStreaming={state.streamingEntryId !== null}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
