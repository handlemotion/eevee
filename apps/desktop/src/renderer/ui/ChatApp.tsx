import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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

function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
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

const TIME_RUN_GAP_MS = 20 * 60_000;

/**
 * Cardless bottom-right floating overlay:
 * - Solid satin-frosted message bubbles floating directly above the composer
 *   with zero outer card, header bar, or empty-state placeholder.
 * - Dynamic window auto-sizing and mouse pass-through on transparent empty pixels.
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
  const [showFullHistory, setShowFullHistory] = useState(false);
  const [isScrolledDown, setIsScrolledDown] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const threadContentRef = useRef<HTMLDivElement | null>(null);
  const controlsWrapRef = useRef<HTMLDivElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const lastMeasuredRef = useRef<{ height: number; hasMessages: boolean }>({
    height: -1,
    hasMessages: false,
  });
  const lastPassthroughRef = useRef<boolean | null>(null);
  const historyMetaRef = useRef<{ visibleCount: number; hasEarlier: boolean }>({
    visibleCount: 0,
    hasEarlier: false,
  });

  const conversation = useMemo(
    () => state.entries.filter((entry): entry is Exclude<ChatEntry, { kind: 'task' }> => entry.kind !== 'task'),
    [state.entries],
  );

  const lastDividerIdx = useMemo(() => {
    for (let i = conversation.length - 1; i >= 0; i--) {
      if (conversation[i]!.kind === 'divider') return i;
    }
    return -1;
  }, [conversation]);

  const visibleEntries = useMemo(
    () => (showFullHistory || lastDividerIdx === -1 ? conversation : conversation.slice(lastDividerIdx + 1)),
    [conversation, lastDividerIdx, showFullHistory],
  );

  const hasEarlierHistory = useMemo(
    () => lastDividerIdx >= 0 && conversation.slice(0, lastDividerIdx).some((e) => e.kind !== 'divider'),
    [conversation, lastDividerIdx],
  );

  const voiceActive = state.voicePhase === 'live' || state.voicePhase === 'connecting';
  const hasThreadContent = visibleEntries.length > 0 || pendingConfirmations.length > 0;
  const hasAboveContent = hasThreadContent || voiceActive;

  historyMetaRef.current = {
    visibleCount: visibleEntries.length,
    hasEarlier: hasEarlierHistory,
  };

  const measureAndResize = useCallback(() => {
    if (!bridge) return;
    const controlsH = controlsWrapRef.current ? controlsWrapRef.current.offsetHeight + 8 : 0;
    const threadH = threadContentRef.current ? threadContentRef.current.offsetHeight + 20 : 0;
    const composerH = composerWrapRef.current ? composerWrapRef.current.offsetHeight : 40;
    const gapH = hasAboveContent && !hasThreadContent ? 8 : 0;
    const outerPad = 28; // pt-3 (12px) + pb-4 (16px)
    const total = Math.ceil(outerPad + controlsH + threadH + gapH + composerH);

    if (
      lastMeasuredRef.current.height !== total ||
      lastMeasuredRef.current.hasMessages !== hasAboveContent
    ) {
      lastMeasuredRef.current = { height: total, hasMessages: hasAboveContent };
      bridge.resizeComposerWindow(total, hasAboveContent);
    }
  }, [bridge, hasAboveContent, hasThreadContent]);

  useLayoutEffect(() => {
    measureAndResize();
  }, [
    measureAndResize,
    visibleEntries,
    pendingConfirmations,
    attachments,
    draft,
    showFullHistory,
    voiceActive,
  ]);

  useEffect(() => {
    if (!bridge) return;
    const obs = new ResizeObserver(() => {
      measureAndResize();
    });
    if (composerWrapRef.current) obs.observe(composerWrapRef.current);
    if (controlsWrapRef.current) obs.observe(controlsWrapRef.current);
    if (threadContentRef.current) obs.observe(threadContentRef.current);
    return () => obs.disconnect();
  }, [bridge, measureAndResize, hasAboveContent, hasThreadContent]);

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
      if (params.get('filled') === '1') {
        setDraft('Can you check logs too?');
      }
      return () => {
        window.removeEventListener('focus', focusComposer);
      };
    }
    void bridge.getChatState().then((snap) => setState(snap));

    const offChat = bridge.onChatUpdated((next) => setState(next));
    const offFocus = bridge.onComposerFocus((opts) => {
      if (
        opts?.expandHistory &&
        historyMetaRef.current.visibleCount === 0 &&
        historyMetaRef.current.hasEarlier
      ) {
        setShowFullHistory(true);
      }
      focusComposer();
    });
    const offDraft = bridge.onChatDraft((d) => {
      setDraft(d.text);
      setAttachments([...d.attachments]);
      setTimeout(() => inputRef.current?.focus(), 20);
    });
    const offConfirm = bridge.onConfirmation((req) => {
      setPendingConfirmations((prev) => (prev.some((x) => x.id === req.id) ? prev : [...prev, req]));
    });
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('focus', focusComposer);
      offChat();
      offFocus();
      offDraft();
      offConfirm();
    };
  }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    const onMove = (event: MouseEvent) => {
      let passthrough: boolean;
      if (event.buttons !== 0) {
        passthrough = false;
      } else {
        const el = document.elementFromPoint(event.clientX, event.clientY);
        const hit = Boolean(el?.closest('[data-floating-hit="true"]'));
        passthrough = !hit;
      }
      if (lastPassthroughRef.current !== passthrough) {
        lastPassthroughRef.current = passthrough;
        bridge.setOverlayMousePassthrough(passthrough);
      }
    };
    window.addEventListener('mousemove', onMove);
    return () => {
      window.removeEventListener('mousemove', onMove);
      if (lastPassthroughRef.current !== false) {
        lastPassthroughRef.current = false;
        bridge.setOverlayMousePassthrough(false);
      }
    };
  }, [bridge]);

  const updateScrollMask = useCallback(() => {
    const el = viewportRef.current;
    if (!el) {
      setIsScrolledDown(false);
      return;
    }
    setIsScrolledDown(el.scrollTop > 4 && el.scrollHeight > el.clientHeight + 2);
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (stickToBottom && el) {
      el.scrollTop = el.scrollHeight;
    }
    updateScrollMask();
  }, [visibleEntries, pendingConfirmations, stickToBottom, updateScrollMask]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        bridge?.hideChatWindow();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bridge]);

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
          { id: `d-${Date.now()}`, kind: 'divider', label: 'Fresh context', at: Date.now() },
        ],
      }));
    }
    setShowFullHistory(false);
    setStickToBottom(true);
    setIsScrolledDown(false);
    inputRef.current?.focus();
  };

  const renderUserBubble = (entry: UserChatEntry, isRun: boolean) => (
    <div
      key={entry.id}
      className={`group animate-rise-in relative flex flex-col items-end ${isRun ? 'mt-1.5' : 'mt-2.5'}`}
    >
      {entry.attachments && entry.attachments.length > 0 ? (
        <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
          {entry.attachments.map((att) => (
            <img
              key={att.id}
              data-floating-hit="true"
              src={`data:${att.mimeType};base64,${att.dataBase64}`}
              alt={att.name}
              className="max-h-[150px] max-w-[210px] rounded-[14px] object-cover [box-shadow:var(--floating-bubble-shadow)]"
            />
          ))}
        </div>
      ) : null}

      {entry.text ? (
        <div className="relative max-w-[84%]">
          <div
            data-floating-hit="true"
            data-selectable
            title={formatTimestamp(entry.at)}
            className="whitespace-pre-wrap break-words rounded-[18px] bg-[var(--floating-surface-solid)] [background-image:var(--user-bubble)] px-3.5 py-2 text-[13.5px] leading-[1.42] text-[var(--user-bubble-fg)] [box-shadow:var(--floating-bubble-shadow)]"
          >
            {entry.text}
          </div>
          <div className="pointer-events-none absolute -top-2.5 left-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
            <div
              data-floating-hit="true"
              className="rounded-full bg-[var(--floating-surface-solid)] px-1 [box-shadow:var(--floating-pill-shadow)]"
            >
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
      className={`group animate-rise-in relative flex items-end gap-2 ${isRun ? 'mt-1.5' : 'mt-2.5'}`}
    >
      <div className="flex h-7 w-7 shrink-0 items-center justify-center">
        {showAvatar ? (
          <div data-floating-hit="true" className="drop-shadow-[0_1px_2px_rgba(0,0,0,0.12)]">
            <MiniOrb size="xs" live={entry.streaming} />
          </div>
        ) : null}
      </div>

      <div className="relative max-w-[80%]">
        <div
          data-floating-hit="true"
          data-selectable
          title={formatTimestamp(entry.at)}
          style={
            entry.error
              ? { boxShadow: '0 0 0 0.5px var(--error-bubble-ring), 0 8px 20px rgba(0, 0, 0, 0.28)' }
              : undefined
          }
          className={`break-words rounded-[18px] px-3.5 py-2 text-[13.5px] leading-[1.42] [box-shadow:var(--floating-bubble-shadow)] ${
            entry.error
              ? 'bg-[var(--error-bubble-bg)] text-[var(--err)]'
              : 'bg-[var(--floating-surface-solid)] [background-image:var(--dork-bubble)] text-[var(--dork-bubble-fg)]'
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
            <div
              data-floating-hit="true"
              className="rounded-full bg-[var(--floating-surface-solid)] px-1 [box-shadow:var(--floating-pill-shadow)]"
            >
              <CopyButton text={entry.text} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );

  return (
    <div
      className={`flex h-full w-full flex-col justify-end px-4 pt-3 pb-4 ${
        bridge ? '' : 'mx-auto max-w-[444px]'
      }`}
    >
      {/* Floating micro-controls row — only visible when bubbles/voice/confirmations are shown */}
      {hasAboveContent ? (
        <div
          ref={controlsWrapRef}
          className="mb-2 flex shrink-0 items-center justify-end gap-1.5"
        >
          {voiceActive ? (
            <button
              type="button"
              data-floating-hit="true"
              onClick={() => bridge?.toggleMute()}
              className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-[var(--floating-surface-solid)] [background-image:var(--floating-surface)] px-2.5 text-[11px] font-medium text-[var(--text)] [box-shadow:var(--floating-pill-shadow)] transition-opacity hover:opacity-90"
            >
              <StatusDot tone={state.voiceMuted ? 'signing_in' : 'connected'} />
              <span>{state.voiceMuted ? 'Muted' : 'Listening'}</span>
            </button>
          ) : null}

          {hasEarlierHistory && !showFullHistory ? (
            <button
              type="button"
              data-floating-hit="true"
              onClick={() => {
                setShowFullHistory(true);
                setStickToBottom(true);
              }}
              className="inline-flex h-6 cursor-pointer items-center rounded-full border-0 bg-[var(--floating-surface-solid)] [background-image:var(--floating-surface)] px-2.5 text-[11px] font-medium text-[var(--muted)] [box-shadow:var(--floating-pill-shadow)] transition-colors hover:text-[var(--text)]"
            >
              Earlier
            </button>
          ) : null}

          <div
            data-floating-hit="true"
            className="inline-flex items-center gap-0.5 rounded-full bg-[var(--floating-surface-solid)] [background-image:var(--floating-surface)] p-0.5 [box-shadow:var(--floating-pill-shadow)]"
          >
            <button
              type="button"
              onClick={handleNewTopic}
              title="New topic"
              aria-label="New topic"
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
            >
              <PlusIcon />
            </button>
            <button
              type="button"
              onClick={() => bridge?.hideChatWindow()}
              title="Close (Esc)"
              aria-label="Close"
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>
      ) : null}

      {/* Cardless floating message stack */}
      {hasThreadContent ? (
        <div
          ref={viewportRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            setStickToBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 64);
            updateScrollMask();
          }}
          className={`-mx-4 flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-2 pb-3 ${
            isScrolledDown ? 'floating-thread-mask' : ''
          }`}
        >
          <div ref={threadContentRef} className="mt-auto flex flex-col">
            {visibleEntries.map((entry, idx) => {
              const prev = idx > 0 ? visibleEntries[idx - 1] : undefined;

              if (entry.kind === 'divider') {
                return showFullHistory ? (
                  <div key={entry.id} className="my-2.5 flex justify-center">
                    <span
                      data-floating-hit="true"
                      className="rounded-full bg-[var(--floating-surface-solid)] px-2.5 py-0.5 text-[11px] text-[var(--muted)] [box-shadow:var(--floating-pill-shadow)]"
                    >
                      {entry.label}
                    </span>
                  </div>
                ) : null;
              }

              const next = idx + 1 < visibleEntries.length ? visibleEntries[idx + 1] : undefined;
              const isRun = prev?.kind === entry.kind && entry.at - prev.at <= TIME_RUN_GAP_MS;
              const isLastInRun =
                !next || next.kind !== entry.kind || next.at - entry.at > TIME_RUN_GAP_MS;

              return entry.kind === 'user'
                ? renderUserBubble(entry, isRun)
                : renderAssistantBubble(entry, isRun, isLastInRun);
            })}

            {pendingConfirmations.length > 0 ? (
              <div className="mt-2.5 flex flex-col gap-2">
                {pendingConfirmations.map((req) => (
                  <div
                    key={req.id}
                    data-floating-hit="true"
                    className="rounded-[16px] bg-[var(--floating-surface-solid)] [background-image:var(--floating-surface)] p-3 [box-shadow:var(--floating-bubble-shadow)]"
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
        </div>
      ) : null}

      {/* Floating bottom-right composer */}
      <div
        ref={composerWrapRef}
        className={`shrink-0 ${hasAboveContent && !hasThreadContent ? 'mt-2' : ''}`}
      >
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
  );
}
