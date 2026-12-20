import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConfirmationRequest } from '@eevee/shared';
import { Button, StatusDot } from '../../../../server/src/client/components/SettingsKit';
import { CopyIcon, PlusIcon } from '../../../../server/src/client/icons';
import type {
  AssistantChatEntry,
  ChatAttachment,
  ChatEntry,
  ChatStateSnapshot,
  UserChatEntry,
} from '../../chat/types';
import { renderChatMarkdown } from '../chat-markdown';
import { ComposerCard } from './ComposerCard';
import { MiniOrb } from './MiniOrb';

const TIME_DIVIDER_GAP_MS = 20 * 60_000;

function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatDayDivider(ms: number): string {
  const date = new Date(ms);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return `Today ${formatTimestamp(ms)}`;

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return `Yesterday ${formatTimestamp(ms)}`;
  }
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${formatTimestamp(ms)}`;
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
    ],
    streamingEntryId: null,
    activeTaskIds: [],
    voicePhase: 'idle',
    voiceMuted: false,
  };
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
      className="inline-flex cursor-pointer items-center gap-1 rounded-[4px] border-0 bg-transparent px-1 py-0.5 text-[11px] text-[var(--muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
    >
      <CopyIcon />
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

/**
 * Floating bottom-center card with Dorks-style grey bubbles on both sides
 * (dork bubble + rail orb on Eevee's replies, grey user bubbles on the right,
 * uniform rounded corners) and the single-row composer docked at the bottom.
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
  const [pendingConfirmations, setPendingConfirmations] = useState<ConfirmationRequest[]>([]);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [stickToBottom, setStickToBottom] = useState(true);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const conversation = useMemo(
    () => state.entries.filter((entry): entry is Exclude<ChatEntry, { kind: 'task' }> => entry.kind !== 'task'),
    [state.entries],
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get('theme');
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.dataset.theme = theme;
    }
    if (!bridge) {
      document.documentElement.classList.add('is-preview');
      if (params.get('filled') === '1') {
        setDraft('Can you check logs too?');
      }
      return;
    }
    void bridge.getChatState().then((snap) => setState(snap));

    const offChat = bridge.onChatUpdated((next) => setState(next));
    const offDraft = bridge.onChatDraft((d) => {
      setDraft(d.text);
      setAttachments([...d.attachments]);
      setTimeout(() => inputRef.current?.focus(), 20);
    });
    const offConfirm = bridge.onConfirmation((req) => {
      setPendingConfirmations((prev) => (prev.some((x) => x.id === req.id) ? prev : [...prev, req]));
    });
    return () => {
      offChat();
      offDraft();
      offConfirm();
    };
  }, [bridge]);

  useEffect(() => {
    if (stickToBottom && viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    }
  }, [conversation.length, state.entries, stickToBottom]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        bridge?.hideChatWindow();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bridge]);

  const voiceActive = state.voicePhase === 'live' || state.voicePhase === 'connecting';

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

  const handleNewTopic = () => {
    if (bridge) {
      void bridge.insertContextDivider();
    } else {
      setState((prev) => ({
        ...prev,
        entries: [
          ...prev.entries,
          { id: `d-${Date.now()}`, kind: 'divider', label: 'New topic', at: Date.now() },
        ],
      }));
    }
    setStickToBottom(true);
    inputRef.current?.focus();
  };

  const renderUserBubble = (entry: UserChatEntry, isRun: boolean) => (
    <div
      key={entry.id}
      className={`group relative flex flex-col items-end ${isRun ? 'mt-1' : 'mt-2.5'}`}
    >
      {entry.attachments && entry.attachments.length > 0 ? (
        <div className="mb-1 flex flex-wrap justify-end gap-1.5">
          {entry.attachments.map((att) => (
            <img
              key={att.id}
              src={`data:${att.mimeType};base64,${att.dataBase64}`}
              alt={att.name}
              className="max-h-[150px] max-w-[210px] rounded-[12px] border border-[var(--card-border)] object-cover"
            />
          ))}
        </div>
      ) : null}

      {entry.text ? (
        <div className="relative max-w-[82%]">
          <div
            data-selectable
            title={formatTimestamp(entry.at)}
            className="whitespace-pre-wrap break-words rounded-[14px] bg-[var(--user-bubble)] px-3.5 py-2 text-[13.5px] leading-[1.42] text-[var(--user-bubble-fg)]"
          >
            {entry.text}
          </div>
          <div className="pointer-events-none absolute -top-2.5 left-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
            <div className="rounded-full bg-[var(--card-bg)] px-1 [box-shadow:var(--frosted-bubble-shadow)]">
              <CopyButton text={entry.text} />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );

  const renderAssistantBubble = (entry: AssistantChatEntry, isRun: boolean, showAvatar: boolean) => (
    <div
      key={entry.id}
      className={`group relative flex items-end gap-1.5 ${isRun ? 'mt-1' : 'mt-2.5'}`}
    >
      {/* 28px rail centered at 28px — exact vertical centerline of the header orb and composer + icon */}
      <div className="flex h-7 w-7 shrink-0 items-center justify-center">
        {showAvatar ? <MiniOrb size="xs" live={entry.streaming} /> : null}
      </div>

      <div className="relative max-w-[78%]">
        <div
          data-selectable
          title={formatTimestamp(entry.at)}
          className={`break-words rounded-[14px] px-3.5 py-2 text-[13.5px] leading-[1.42] ${
            entry.error
              ? 'bg-[color-mix(in_srgb,var(--err)_12%,var(--card-bg))] text-[var(--err)]'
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

        {!entry.streaming && entry.text ? (
          <div className="pointer-events-none absolute -top-2.5 right-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
            <div className="rounded-full bg-[var(--card-bg)] px-1 [box-shadow:var(--frosted-bubble-shadow)]">
              <CopyButton text={entry.text} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className={`h-full w-full p-3 ${bridge ? '' : 'mx-auto flex max-w-[460px] items-end justify-center'}`}>
      <div className="flex h-full w-full flex-col overflow-hidden rounded-[22px] border-0 bg-[var(--card-bg)] [box-shadow:var(--frosted-shadow)]">
        {/* Minimal single-row draggable header (orb centered at 28px to match message rail and composer +) */}
        <header className="app-drag flex h-11 shrink-0 items-center justify-between border-b border-[var(--row-divider)] px-3.5">
          <div className="flex items-center gap-1.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center">
              <MiniOrb size="xs" live={voiceActive && !state.voiceMuted} />
            </div>
            <span className="text-[13px] font-medium text-[var(--ink)]">Eevee</span>
            {voiceActive ? (
              <button
                type="button"
                onClick={() => bridge?.toggleMute()}
                className="app-no-drag inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--card-border)] bg-[var(--row-hover)] px-2 py-0.5 text-[11px] font-medium text-[var(--text)]"
              >
                <StatusDot tone={state.voiceMuted ? 'signing_in' : 'connected'} />
                <span>{state.voiceMuted ? 'Muted' : 'Listening'}</span>
              </button>
            ) : null}
          </div>

          <div className="app-no-drag flex items-center gap-0.5">
            <button
              type="button"
              onClick={handleNewTopic}
              title="New topic"
              aria-label="New topic"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
            >
              <PlusIcon />
            </button>
            <button
              type="button"
              onClick={() => bridge?.hideChatWindow()}
              title="Close (Esc)"
              aria-label="Close"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </header>

        {/* Scrollable Dorks-style grey bubble thread (edges locked to 14px with header & composer) */}
        <div
          ref={viewportRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            setStickToBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 64);
          }}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 py-3"
        >
          {conversation.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
              <MiniOrb size="sm" />
              <div className="text-[13.5px] font-medium text-[var(--ink)]">Ask Eevee anything</div>
            </div>
          ) : (
            <div className="mt-auto flex flex-col">
              {(() => {
                let prevTime = 0;
                return conversation.map((entry, idx) => {
                  const prev = idx > 0 ? conversation[idx - 1] : undefined;

                  if (entry.kind === 'divider') {
                    prevTime = entry.at;
                    return (
                      <div
                        key={entry.id}
                        className="my-3.5 flex items-center gap-2.5 text-[11px] text-[var(--muted)]"
                      >
                        <span className="h-px flex-1 bg-[var(--row-divider)]" />
                        <span>{entry.label}</span>
                        <span className="h-px flex-1 bg-[var(--row-divider)]" />
                      </div>
                    );
                  }

                  const needsTime = prevTime === 0 || entry.at - prevTime > TIME_DIVIDER_GAP_MS;
                  prevTime = entry.at;

                  const next = idx + 1 < conversation.length ? conversation[idx + 1] : undefined;
                  const isRun = !needsTime && prev?.kind === entry.kind && entry.at - prev.at <= TIME_DIVIDER_GAP_MS;
                  const isLastInRun =
                    !next ||
                    next.kind !== entry.kind ||
                    next.at - entry.at > TIME_DIVIDER_GAP_MS;

                  const node =
                    entry.kind === 'user'
                      ? renderUserBubble(entry, isRun)
                      : renderAssistantBubble(entry, isRun, isLastInRun);

                  if (needsTime) {
                    return (
                      <div key={entry.id}>
                        <div className="mb-1 flex justify-center text-[11px] text-[var(--muted)]">
                          {formatDayDivider(entry.at)}
                        </div>
                        {node}
                      </div>
                    );
                  }
                  return node;
                });
              })()}
            </div>
          )}

          {pendingConfirmations.length > 0 ? (
            <div className="mt-2.5 flex flex-col gap-2">
              {pendingConfirmations.map((req) => (
                <div
                  key={req.id}
                  className="rounded-[14px] border border-[color-mix(in_srgb,var(--warn)_40%,var(--card-border))] bg-[var(--card-bg)] p-3"
                >
                  <div className="text-[13px] font-medium text-[var(--ink)]">{req.summary}</div>
                  {req.details ? (
                    <div className="mt-1 whitespace-pre-wrap text-[12px] text-[var(--muted)]">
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

        {/* Tight single-row frosted composer docked at bottom of card (10px outer + 4px inner = 14px aligned with bubbles) */}
        <div className="shrink-0 px-2.5 pt-0 pb-2.5">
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
            onEscape={() => bridge?.hideChatWindow()}
            isStreaming={state.streamingEntryId !== null}
          />
        </div>
      </div>
    </div>
  );
}
