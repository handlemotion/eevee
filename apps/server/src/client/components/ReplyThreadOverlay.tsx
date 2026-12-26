import { IconCrossSmall } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconCrossSmall';
import {
  collectThread,
  formatSessionDivider,
  MESSAGE_BUBBLE,
  MESSAGE_TEXT,
  SESSION_GAP_MS,
  type ChatReceipt,
  type ReplyTo,
} from '@eevee/shared';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ChatAttachment } from '../api.js';
import { renderChatText } from '../lib/chat-markdown.js';
import { AssistantLinks, type AssistantBubbleEntry, type UserBubbleEntry } from './ChatBubbles.js';
import { MAX_CHAT_IMAGES, readChatImages } from '../lib/chat-images.js';
import { ComposerCard } from './ComposerCard.js';
import { ImageDropZone } from './ImageDropZone.js';
import { MessageReceipt } from './MessageReceipt.js';
import { MiniOrb } from './MiniOrb.js';
import { TypingDots } from './TypingDots.js';

export interface ActiveReplyThread {
  root: ReplyTo;
  autoFocus: boolean;
  /** The message id + screen rect the user clicked/swiped, for iOS-style FLIP entry. */
  sourceId?: string;
  sourceRect?: { top: number; left: number; width: number; height: number };
}

const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';
const BUBBLE_STYLE = {
  padding: `${MESSAGE_BUBBLE.paddingY}px ${MESSAGE_BUBBLE.paddingX}px`,
  borderRadius: MESSAGE_BUBBLE.borderRadius,
  minWidth: MESSAGE_BUBBLE.minWidth,
  fontSize: MESSAGE_TEXT.desktop.fontSize,
  lineHeight: `${MESSAGE_TEXT.desktop.lineHeight}px`,
};

/**
 * Full-screen frosted reply thread overlay:
 * - Same exact column width (`max-w-[600px] px-3.5 sm:px-6 md:max-w-[776px] md:px-[112px]`) as the main chat
 * - Close button sits in the exact top-right slot of the user avatar
 * - FLIP-animates the clicked/swiped message strictly along Y from its spot in the chat into the
 *   thread while neighboring messages and the Reply composer glide smoothly into place
 */
export function ReplyThreadOverlay({
  thread,
  entries,
  receipt,
  isDesktop = false,
  alignCloseLeft = false,
  onSend,
  onBubbleClick,
  onClose,
}: {
  thread: ActiveReplyThread;
  entries: Array<UserBubbleEntry | AssistantBubbleEntry>;
  receipt: ChatReceipt | null;
  isDesktop?: boolean;
  alignCloseLeft?: boolean;
  onSend: (text: string, attachments: ChatAttachment[], replyTo: ReplyTo) => void;
  onBubbleClick: (event: MouseEvent<HTMLDivElement>) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [closing, setClosing] = useState(false);
  const veilRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const msgRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const messages = useMemo(() => {
    const { root, replies } = collectThread(entries, thread.root.id);
    const rootEntry: UserBubbleEntry | AssistantBubbleEntry =
      root ??
      (thread.root.role === 'user'
        ? { id: thread.root.id, kind: 'user', text: thread.root.text, at: replies[0]?.at ?? Date.now() }
        : { id: thread.root.id, kind: 'assistant', text: thread.root.text, at: replies[0]?.at ?? Date.now() });
    return [rootEntry, ...replies];
  }, [entries, thread.root]);

  /** Direct visual children of a message wrapper (never animate the wrapper itself, or it creates a backdrop root that hides light-mode optical glass bubbles). */
  const messageTargets = (el: HTMLDivElement) =>
    Array.from(el.children).filter((child): child is HTMLElement => child instanceof HTMLElement);

  const dismiss = useCallback(() => {
    if (closing) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      onClose();
      return;
    }
    setClosing(true);
    const timing: KeyframeAnimationOptions = { duration: 220, easing: EASE_OUT, fill: 'forwards' };
    const anim = veilRef.current?.animate([{ opacity: 1 }, { opacity: 0 }], timing);
    closeBtnRef.current?.animate([{ opacity: 1 }, { opacity: 0 }], timing);
    composerRef.current?.animate([{ opacity: 1 }, { opacity: 0 }], timing);
    msgRefs.current.forEach((el) => {
      messageTargets(el).forEach((child) => {
        child.animate([{ opacity: 1 }, { opacity: 0 }], timing);
      });
    });
    if (anim) {
      anim.onfinish = () => onClose();
    } else {
      window.setTimeout(onClose, 220);
    }
  }, [closing, onClose]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismiss]);

  // iOS-style shared-element FLIP entry: the clicked message glides from its main-chat position
  // into its new thread spot while the other messages and composer smoothly settle around it.
  // Animate `veilRef` opacity only (keeping blur fixed) and animate each bubble element directly
  // rather than its parent wrapper so no ancestor establishes a backdrop root that clears
  // light-mode `backdrop-filter` bubble fills during the transition.
  useLayoutEffect(() => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;

    veilRef.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 360, easing: EASE_OUT });
    closeBtnRef.current?.animate(
      [
        { opacity: 0, transform: 'scale(0.82)' },
        { opacity: 1, transform: 'scale(1)' },
      ],
      { duration: 220, easing: EASE_OUT },
    );
    composerRef.current?.animate(
      [
        { opacity: 0, transform: 'translateY(16px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 260, easing: EASE_OUT },
    );

    const sourceId = thread.sourceId ?? thread.root.id;
    const sourceRect = thread.sourceRect;
    const sourceIdx = messages.findIndex((m) => m.id === sourceId);

    messages.forEach((m, idx) => {
      const el = msgRefs.current.get(m.id);
      if (!el) return;
      const targets = messageTargets(el);
      if (sourceRect && m.id === sourceId) {
        const bubble = el.querySelector<HTMLElement>('[data-thread-bubble]') ?? el;
        const targetRect = bubble.getBoundingClientRect();
        const dy = sourceRect.top - targetRect.top;
        targets.forEach((child) => {
          child.animate(
            [
              { transform: `translate3d(0, ${dy}px, 0)` },
              { transform: 'translate3d(0, 0, 0)' },
            ],
            { duration: 340, easing: EASE_OUT },
          );
        });
      } else {
        const direction = sourceIdx !== -1 && idx < sourceIdx ? -14 : 14;
        targets.forEach((child) => {
          child.animate(
            [
              { opacity: 0, transform: `translate3d(0, ${direction}px, 0) scale(0.98)` },
              { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
            ],
            { duration: 300, easing: EASE_OUT },
          );
        });
      }
    });
    // Only run on mount for the opened thread.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread.root.id]);

  useEffect(() => {
    if (thread.autoFocus) inputRef.current?.focus();
  }, [thread.autoFocus, thread.root.id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, messages[messages.length - 1]?.text]);

  const handleSubmit = () => {
    const text = draft.trim();
    if (!text && attachments.length === 0) return;
    onSend(text, attachments, thread.root);
    setDraft('');
    setAttachments([]);
  };

  const addImages = (images: ChatAttachment[]) =>
    setAttachments((prev) => [...prev, ...images].slice(0, MAX_CHAT_IMAGES));

  const addFiles = (files: File[]) => {
    void readChatImages(files, attachments.length).then(addImages);
    inputRef.current?.focus();
  };

  const handlePickImages = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.onchange = () => addFiles(Array.from(input.files ?? []));
    input.click();
  };

  const closePosClass = isDesktop
    ? alignCloseLeft
      ? 'app-no-drag top-4 left-4'
      : 'app-no-drag top-4 right-4'
    : 'top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))]';

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Reply thread"
      onClick={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
      className="fixed inset-0 z-50 flex flex-col"
    >
      {/* Matching chat gradient veil smoothly blurs and fades out other messages with full contrast */}
      <div
        ref={veilRef}
        aria-hidden="true"
        style={{ background: 'var(--chat-backdrop)' }}
        className="pointer-events-none absolute inset-0 backdrop-blur-[18px]"
      />
      {/* Centered Orb in the exact same header slot as the main chat */}
      <div className="pointer-events-none fixed inset-x-0 top-0 z-10 flex h-[68px] items-center justify-center select-none">
        <MiniOrb size="sm" />
      </div>

      {/* Close X in the exact same top-right position & call-button style */}
      <button
        ref={closeBtnRef}
        type="button"
        onClick={dismiss}
        aria-label="Close thread"
        className={`fixed z-20 inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--user-avatar-bg)] text-[var(--muted)] transition-[background-color,color,transform] duration-150 hover:bg-[color-mix(in_srgb,var(--user-avatar-bg),var(--ink)_6%)] hover:text-[var(--ink)] active:scale-[0.96] ${closePosClass}`}
      >
        <IconCrossSmall size={17} aria-hidden="true" />
      </button>

      {/* Scrollable thread messages: exact same column width & padding as main chat */}
      <div
        ref={scrollRef}
        onClick={(e) => {
          if (e.target === e.currentTarget) dismiss();
        }}
        className="relative z-10 min-h-0 flex-1 overflow-y-auto pb-6"
      >
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) dismiss();
          }}
          className="mx-auto flex w-full max-w-[600px] flex-col px-3.5 pt-[72px] sm:px-6 sm:pt-[76px] md:max-w-[776px] md:px-[112px]"
        >
          {messages.map((entry, index) => {
            const prev = messages[index - 1];
            const showDivider = prev !== undefined && entry.at - prev.at >= SESSION_GAP_MS;
            const isRun = !showDivider && prev !== undefined && prev.kind === entry.kind;
            const mine = entry.kind === 'user';

            return (
              <div key={entry.id} className="flex flex-col">
                {showDivider ? (
                  <div className="py-6 text-center text-[12.5px] text-[var(--muted)] select-none">
                    {formatSessionDivider(entry.at)}
                  </div>
                ) : null}
                <div
                  ref={(node) => {
                    if (node) msgRefs.current.set(entry.id, node);
                    else msgRefs.current.delete(entry.id);
                  }}
                  className={`flex flex-col ${mine ? 'items-end' : 'items-start'} ${
                    index === 0 || showDivider ? 'mt-0' : isRun ? 'mt-2' : 'mt-5'
                  }`}
                >
                  {entry.kind === 'assistant' && entry.streaming && !entry.text ? (
                    <div
                      style={BUBBLE_STYLE}
                      className="bg-[var(--dork-bubble-fill,var(--dork-bubble))] text-[var(--dork-bubble-fg)] [backdrop-filter:var(--dork-bubble-backdrop,blur(12px))]"
                    >
                      <TypingDots />
                    </div>
                  ) : entry.text ? (
                    <div
                      data-selectable
                      data-thread-bubble
                      style={BUBBLE_STYLE}
                      className={`max-w-[86%] min-w-0 [overflow-wrap:anywhere] sm:max-w-[80%] ${
                        mine
                          ? 'whitespace-pre-wrap bg-[var(--user-bubble)] text-[var(--user-bubble-fg)]'
                          : 'bg-[var(--dork-bubble-fill,var(--dork-bubble))] text-[var(--dork-bubble-fg)] [backdrop-filter:var(--dork-bubble-backdrop,blur(12px))]'
                      }`}
                    >
                      {mine ? (
                        <div className="mx-auto w-fit">{entry.text}</div>
                      ) : (
                        <div
                          className="eevee-md mx-auto w-fit"
                          onClick={onBubbleClick}
                          dangerouslySetInnerHTML={{ __html: renderChatText(entry.text) }}
                        />
                      )}
                    </div>
                  ) : null}
                  {receipt?.messageId === entry.id ? <MessageReceipt phase={receipt.phase} at={entry.at} /> : null}
                  {entry.kind === 'assistant' && entry.meta?.links && entry.meta.links.length > 0 ? (
                    <div className={`${entry.text ? 'mt-2 ' : ''}w-full`}>
                      <AssistantLinks links={entry.meta.links} />
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <ImageDropZone onDrop={addFiles} />

      {/* Bottom Reply composer: exact same width as main chat composer */}
      <div
        ref={composerRef}
        className="relative z-10 mx-auto w-full max-w-[600px] shrink-0 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-5"
      >
        <ComposerCard
          inputRef={inputRef}
          value={draft}
          onChange={setDraft}
          attachments={attachments}
          onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
          onPickImages={handlePickImages}
          onAddImages={addImages}
          placeholder="Reply"
          onSubmit={handleSubmit}
          onEscape={dismiss}
          autoFocus={thread.autoFocus}
        />
      </div>
    </div>,
    document.body,
  );
}
